import { BadRequestException, Injectable, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { UserService } from '../user/user.service';
import { JwtService } from '@nestjs/jwt';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { UserStatus } from '../../common/enum/user-status.enum';
import * as crypto from 'crypto';
import nodemailer from 'nodemailer';
import { emitSocialEvent, revokeChatUserSessions } from '../../common/socket/chat-socket';
import { notifyWebRevalidate } from '../../common/utils/web-revalidate';
import { assertPasswordPolicy } from '../../common/auth/password-policy';
import { isAccountUsable } from '../../common/auth/account-status';
import { SystemSettingService } from '../system-setting/system-setting.service';
import { getAccessTokenSecret, getRefreshTokenSecret } from '../../common/auth/jwt-secrets';
import { storeUpload } from '../../common/storage/storage';
import { assertMediaUpload, buildMediaFileName, decodeBase64Upload, UPLOAD_LIMITS } from '../../common/storage/upload-policy';

type PairingState = {
  pairingId: number;
  pairingCode: string;
  secretToken: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';
  expiresAt: Date;
  approvedUserId?: number;
  accessToken?: string;
  refreshToken?: string;
};

type OtpCacheEntry = {
    codeHash: string;
    expiresAt: number;
    attempts: number;
};

const MAX_OTP_ATTEMPTS = 5;

@Injectable()
export class AuthService {
    private static pairingMap = new Map<number, PairingState>();
    private static pairingCounter = 1;
    private static otpCache = new Map<string, OtpCacheEntry>();
    private static rateCache = new Map<string, { count: number; resetAt: number }>();

    constructor(
        private userService: UserService,
        private jwtService: JwtService,
        private systemSettingService: SystemSettingService,
    ) { }

    private isEmail(input: string) {
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input);
    }

    private normalizeIdentifier(raw: string) {
        const text = String(raw || '').trim();
        if (!text) {
            throw new BadRequestException('Vui lòng nhập email hoặc số điện thoại hợp lệ');
        }

        if (this.isEmail(text)) {
            return text.toLowerCase();
        }

        if (/^[0-9\-+() ]{7,}$/.test(text)) {
            return text.replace(/\s/g, '');
        }

        throw new BadRequestException('Vui lòng nhập email hoặc số điện thoại hợp lệ');
    }

    private normalizePhoneForSms(raw: string) {
        const digitsOrPlus = String(raw || '').trim().replace(/[^\d+]/g, '');

        if (/^\+84\d{8,10}$/.test(digitsOrPlus)) {
            return digitsOrPlus;
        }

        if (/^84\d{8,10}$/.test(digitsOrPlus)) {
            return `+${digitsOrPlus}`;
        }

        if (/^0\d{8,10}$/.test(digitsOrPlus)) {
            return `+84${digitsOrPlus.slice(1)}`;
        }

        if (/^\+\d{8,15}$/.test(digitsOrPlus)) {
            return digitsOrPlus;
        }

        throw new BadRequestException('Số điện thoại cần đúng định dạng, ví dụ 0901234567 hoặc +84901234567.');
    }

    private createNumericCode(length = 6) {
        return Array.from({ length }, () => crypto.randomInt(10)).join('');
    }

    private createPairingCode(length = 6) {
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        return Array.from({ length }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    }

    private getGoogleCallbackUrl() {
        return String(process.env.GOOGLE_CALLBACK_URL || `${String(process.env.API_PUBLIC_URL || process.env.BACKEND_PUBLIC_URL || 'http://localhost:5000/api').replace(/\/$/, '')}/auth/google/callback`);
    }

    private addMinutes(minutes: number) {
        const d = new Date();
        d.setMinutes(d.getMinutes() + minutes);
        return d;
    }

    private async getAuthFlags() {
        const { settings } = await this.systemSettingService.getAdminSettings();
        return {
            requireEmailVerification: settings.otp && process.env.AUTH_REQUIRE_EMAIL_VERIFICATION !== 'false',
            exposeDebugCodes: process.env.AUTH_EXPOSE_DEBUG_CODES === 'true',
            exposeOtpErrors:
                process.env.AUTH_EXPOSE_OTP_ERRORS === 'true' ||
                (process.env.NODE_ENV || 'development') !== 'production',
            allowRegistration: settings.register,
            shortAdminSession: settings.session,
            maintenance: settings.maintenance,
            rateLimit: settings.rate,
        };
    }

    private buildOtpFailureMessage(delivery: { channel?: string; reason?: string; error?: string }) {
        const base = 'Không thể gửi OTP thật. Vui lòng kiểm tra cấu hình Email/SMS và thử lại.';
        const exposeOtpErrors =
            process.env.AUTH_EXPOSE_OTP_ERRORS === 'true' ||
            (process.env.NODE_ENV || 'development') !== 'production';
        if (!exposeOtpErrors) return base;

        const detail = [delivery.channel, delivery.reason, delivery.error].filter(Boolean).join(' - ');
        return detail ? `${base} Chi tiết: ${detail}` : base;
    }

    private async assertRateAllowed(scope: string, identifier: string, maxAttempts = 10) {
        const { rateLimit } = await this.getAuthFlags();
        if (!rateLimit) return;
        // Không validate định dạng ở đây: username (admin/mod) cũng phải đăng nhập được.
        const key = `${scope}:${String(identifier || 'unknown').trim().toLowerCase()}`;
        const now = Date.now();
        const row = AuthService.rateCache.get(key);
        if (!row || row.resetAt <= now) {
            AuthService.rateCache.set(key, { count: 1, resetAt: now + 60_000 });
            return;
        }
        row.count += 1;
        if (row.count > maxAttempts) {
            throw new BadRequestException('Bạn thao tác quá nhanh. Vui lòng thử lại sau ít phút.');
        }
    }

    private async sendSmsOtp(identifier: string, code: string, purpose: 'verify' | 'reset') {
        const accountSid = String(process.env.TWILIO_ACCOUNT_SID || process.env.OTP_SMS_ACCOUNT_SID || '').trim();
        const authToken = String(process.env.TWILIO_AUTH_TOKEN || process.env.OTP_SMS_AUTH_TOKEN || '').trim();
        const from = String(process.env.TWILIO_FROM || process.env.OTP_SMS_FROM || '').trim();
        const to = this.normalizePhoneForSms(identifier);

        if (!accountSid || !authToken || !from) {
            return {
                sent: false,
                channel: 'sms',
                destination: to,
                reason: 'SMS provider chưa được cấu hình',
                error: 'Missing Twilio config',
            };
        }

        const message =
            purpose === 'verify'
                ? `Ma xac thuc ZZChat cua ban la: ${code}. Ma co hieu luc trong 10 phut.`
                : `Ma dat lai mat khau ZZChat cua ban la: ${code}. Ma co hieu luc trong 10 phut.`;

        try {
            const credentials = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
            const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
                method: 'POST',
                headers: {
                    Authorization: `Basic ${credentials}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({ To: to, From: from, Body: message }).toString(),
            });
            const data = (await response.json().catch(() => ({}))) as { message?: string; sid?: string };

            if (!response.ok) {
                return {
                    sent: false,
                    channel: 'sms',
                    destination: to,
                    reason: 'sms-error',
                    error: data.message || `Twilio HTTP ${response.status}`,
                };
            }

            return {
                sent: true,
                channel: 'sms',
                destination: to,
                reason: data.sid || 'sent',
                error: undefined,
            };
        } catch (error: any) {
            return {
                sent: false,
                channel: 'sms',
                destination: to,
                reason: 'sms-error',
                error: error?.message || 'SMS send failed',
            };
        }
    }

    private async sendOtp(identifier: string, code: string, purpose: 'verify' | 'reset') {
        if (!this.isEmail(identifier)) {
            return this.sendSmsOtp(identifier, code, purpose);
        }

        const smtpHost = String(process.env.OTP_SMTP_HOST || process.env.SMTP_HOST || '').trim();
        const smtpUser = String(process.env.OTP_SMTP_USER || process.env.SMTP_USER || '').trim();
        const smtpPass = String(
            process.env.OTP_SMTP_PASS ||
            process.env.SMTP_PASS ||
            process.env.OTP_SMTP_PASSWORD ||
            process.env.SMTP_PASSWORD ||
            '',
        ).trim();
        const smtpFrom = String(process.env.OTP_SMTP_FROM || process.env.SMTP_FROM || smtpUser || '').trim();
        const smtpPort = Number(process.env.OTP_SMTP_PORT || process.env.SMTP_PORT || 587);
        const smtpSecure = String(process.env.OTP_SMTP_SECURE || process.env.SMTP_SECURE || '') === 'true' || smtpPort === 465;

        if (!smtpHost || !smtpUser || !smtpPass || !smtpFrom) {
            return {
                sent: false,
                channel: 'email',
                destination: identifier,
                reason: 'SMTP chưa cấu hình',
                error: 'Missing SMTP config',
            };
        }

        try {
            const transporter = nodemailer.createTransport({
                host: smtpHost,
                port: smtpPort,
                secure: smtpSecure,
                auth: { user: smtpUser, pass: smtpPass },
            });

            await transporter.sendMail({
                from: smtpFrom,
                to: identifier,
                subject: purpose === 'verify' ? 'Ma xac thuc tai khoan' : 'Ma dat lai mat khau',
                text: `Ma OTP cua ban la: ${code}`,
            });

            return {
                sent: true,
                channel: 'email',
                destination: identifier,
                reason: 'sent',
                error: undefined,
            };
        } catch (error: any) {
            return {
                sent: false,
                channel: 'email',
                destination: identifier,
                reason: 'smtp-error',
                error: error?.message || 'SMTP send failed',
            };
        }
    }

    private getOtpCacheKey(identifier: string, purpose: 'verify' | 'reset') {
        return `${purpose}:${identifier}`;
    }

    private hashOtp(identifier: string, purpose: 'verify' | 'reset', code: string) {
        const secret = process.env.OTP_CACHE_SECRET || getAccessTokenSecret();
        return crypto
            .createHmac('sha256', secret)
            .update(`${purpose}:${identifier}:${code}`)
            .digest('hex');
    }

    private pruneExpiredOtp() {
        const now = Date.now();
        for (const [key, value] of AuthService.otpCache.entries()) {
            if (value.expiresAt <= now) AuthService.otpCache.delete(key);
        }
    }

    private async saveOtp(identifier: string, code: string, purpose: 'verify' | 'reset', expiresAt: Date) {
        this.pruneExpiredOtp();
        AuthService.otpCache.set(this.getOtpCacheKey(identifier, purpose), {
            codeHash: this.hashOtp(identifier, purpose, code),
            expiresAt: expiresAt.getTime(),
            attempts: 0,
        });
    }

    private async consumeOtp(identifier: string, code: string, purpose: 'verify' | 'reset') {
        const key = this.getOtpCacheKey(identifier, purpose);
        const row = AuthService.otpCache.get(key);
        if (!row) return false;
        if (row.expiresAt <= Date.now()) {
            AuthService.otpCache.delete(key);
            return false;
        }
        const expected = Buffer.from(row.codeHash, 'hex');
        const actual = Buffer.from(this.hashOtp(identifier, purpose, code), 'hex');
        const matched = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
        if (matched) {
            AuthService.otpCache.delete(key);
            return true;
        }
        // Nhập sai không hủy mã ngay (tránh người khác phá OTP của nạn nhân), nhưng giới hạn số lần thử.
        row.attempts += 1;
        if (row.attempts >= MAX_OTP_ATTEMPTS) AuthService.otpCache.delete(key);
        return false;
    }

    private async deleteOtp(identifier: string, purpose: 'verify' | 'reset') {
        AuthService.otpCache.delete(this.getOtpCacheKey(identifier, purpose));
    }

    private assertAccountUsable(user: any) {
        if (!isAccountUsable(user)) {
            throw new UnauthorizedException('Tài khoản không còn khả dụng');
        }
    }

    private async issueTokens(user: any) {
        const { shortAdminSession } = await this.getAuthFlags();
        const isStaff = ['ADMIN', 'MODERATOR'].includes(String(user.role || '').toUpperCase());
        const accessExpiresIn = shortAdminSession && isStaff
            ? (process.env.JWT_ADMIN_SHORT_ACCESS_EXPIRES_IN || '5m')
            : (process.env.JWT_ACCESS_EXPIRES_IN || '15m');
        const refreshExpiresIn = shortAdminSession && isStaff
            ? (process.env.JWT_ADMIN_SHORT_REFRESH_EXPIRES_IN || '30m')
            : (process.env.JWT_REFRESH_EXPIRES_IN || '7d');
        const payload = {
            id: user.userId,
            email: user.email,
            phone: user.phone,
            fullName: user.displayName,
            role: user.role,
            accountStatus: user.status,
            avatarUrl: user.avatarUrl || null,
            isVerified: Boolean(user.isVerified),
            permissions: typeof user.permissions === 'string'
                ? user.permissions.split(',').map((item: string) => item.trim()).filter(Boolean)
                : [],
        };

        const accessToken = await this.jwtService.signAsync(payload, {
            secret: getAccessTokenSecret(),
            expiresIn: accessExpiresIn as any,
        });

        // jti ngẫu nhiên để hai lần đăng nhập cùng giây không sinh trùng token.
        const refreshToken = await this.jwtService.signAsync({ ...payload, jti: crypto.randomUUID() }, {
            secret: getRefreshTokenSecret(),
            expiresIn: refreshExpiresIn as any,
        });

        const decodedRefresh = this.jwtService.decode(refreshToken) as { exp?: number } | null;
        const refreshExpiresAt = decodedRefresh?.exp ? new Date(decodedRefresh.exp * 1000) : this.addMinutes(7 * 24 * 60);
        // Mỗi thiết bị một refresh token riêng → đăng nhập máy khác không đá văng máy này.
        await this.userService.storeRefreshToken(user.userId, refreshToken, refreshExpiresAt);

        return {
            accessToken,
            refreshToken,
            user: this.userService.toProfile(user),
        };
    }

    private async findOrCreateSocialUser(profile: { email: string; name?: string; avatarUrl?: string | null }) {
        const email = profile.email.trim().toLowerCase();
        if (!email) {
            throw new BadRequestException('Không lấy được email từ tài khoản mạng xã hội.');
        }

        const existing = await this.userService.findByEmailOrPhone(email);
        if (existing) {
            this.assertAccountUsable(existing);
            if (!existing.isVerified) {
                // Tài khoản chưa xác thực có thể do người khác đăng ký trước bằng email này.
                // Google đã chứng minh quyền sở hữu email → xóa mật khẩu và phiên cũ trước khi xác thực.
                await this.userService.resetCredentialsForVerifiedOwner(existing.userId);
                return (await this.userService.findOne(existing.userId)) || existing;
            }
            const flags = await this.getAuthFlags();
            if (flags.maintenance && String(existing.role || '').toUpperCase() !== 'ADMIN') {
                throw new ForbiddenException('Hệ thống đang bảo trì. Vui lòng quay lại sau.');
            }
            return existing;
        }

        const flags = await this.getAuthFlags();
        if (!flags.allowRegistration || flags.maintenance) {
            throw new ForbiddenException('Đăng ký mới đang tạm đóng.');
        }

        return this.userService.create(
            {
                emailOrPhone: email,
                email,
                password: '',
                displayName: profile.name || email.split('@')[0],
                username: undefined,
                sex: null as any,
                dateOfBirth: null as any,
                phone: null as any,
                avatarUrl: profile.avatarUrl || undefined,
            },
            { isVerified: true },
        );
    }

    async loginWithGoogleCode(code: string) {
        const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
        const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
        const redirectUri = this.getGoogleCallbackUrl();

        if (!clientId || !clientSecret) {
            throw new BadRequestException('Chưa cấu hình GOOGLE_CLIENT_ID hoặc GOOGLE_CLIENT_SECRET.');
        }

        const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                client_id: clientId,
                client_secret: clientSecret,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code',
            }).toString(),
        });
        const tokenData = (await tokenResponse.json().catch(() => ({}))) as {
            access_token?: string;
            error_description?: string;
        };

        if (!tokenResponse.ok || !tokenData.access_token) {
            throw new BadRequestException(tokenData.error_description || 'Không thể xác thực Google.');
        }

        const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        const profile = (await profileResponse.json().catch(() => ({}))) as {
            email?: string;
            name?: string;
            picture?: string;
        };

        if (!profileResponse.ok || !profile.email) {
            throw new BadRequestException('Không lấy được thông tin tài khoản Google.');
        }

        const user = await this.findOrCreateSocialUser({
            email: profile.email,
            name: profile.name,
            avatarUrl: profile.picture,
        });
        return this.issueTokens(user);
    }

    async loginWithGoogleIdToken(idToken: string) {
        const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
        if (!clientId) {
            throw new BadRequestException('Chưa cấu hình GOOGLE_CLIENT_ID.');
        }

        const tokenResponse = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
        const profile = (await tokenResponse.json().catch(() => ({}))) as {
            aud?: string;
            email?: string;
            name?: string;
            picture?: string;
            error_description?: string;
        };

        if (!tokenResponse.ok || profile.aud !== clientId || !profile.email) {
            throw new BadRequestException(profile.error_description || 'Google id_token không hợp lệ.');
        }

        const user = await this.findOrCreateSocialUser({
            email: profile.email,
            name: profile.name,
            avatarUrl: profile.picture,
        });
        return this.issueTokens(user);
    }

    async login(loginDto: LoginDto): Promise<any> {
        const identifier =
            loginDto.emailOrPhone || loginDto.email || loginDto.phone || loginDto.username;

        if (!identifier) {
            throw new BadRequestException('Thiếu thông tin đăng nhập');
        }
        await this.assertRateAllowed('login', identifier, 12);

        const user = await this.userService.findByEmailOrPhone(identifier) ||
            await this.userService.findOneByUsername(identifier);

        if (!user) {
            throw new UnauthorizedException('Email/số điện thoại hoặc mật khẩu không chính xác');
        }

        this.assertAccountUsable(user);

        const flags = await this.getAuthFlags();
        if (flags.maintenance && String(user.role || '').toUpperCase() !== 'ADMIN') {
            throw new ForbiddenException('Hệ thống đang bảo trì. Vui lòng quay lại sau.');
        }

        const matched = await this.userService.checkPassword(user, loginDto.password);
        if (!matched) {
            throw new UnauthorizedException('Email/số điện thoại hoặc mật khẩu không chính xác');
        }

        if (flags.requireEmailVerification && !Boolean(user.isVerified)) {
            throw new UnauthorizedException('Tài khoản chưa xác thực OTP. Vui lòng xác thực trước khi đăng nhập.');
        }

        return this.issueTokens(user);
    }

    async register(registerDto: RegisterDto): Promise<any> {
        const rawIdentifier = registerDto.emailOrPhone || registerDto.email || registerDto.phone;

        if (!rawIdentifier || !registerDto.password) {
            throw new BadRequestException('Thiếu thông tin đăng ký');
        }
        assertPasswordPolicy(registerDto.password);
        await this.assertRateAllowed('register', rawIdentifier, 6);
        const flags = await this.getAuthFlags();
        if (!flags.allowRegistration || flags.maintenance) {
            throw new ForbiddenException('Đăng ký mới đang tạm đóng.');
        }

        const normalized = this.normalizeIdentifier(rawIdentifier);
        const isEmail = this.isEmail(normalized);

        const payload: RegisterDto = {
            ...registerDto,
            email: isEmail ? normalized.toLowerCase() : registerDto.email,
            phone: isEmail ? registerDto.phone : normalized,
            displayName: registerDto.fullName || registerDto.displayName,
            sex:
                registerDto.sex ??
                ({ male: 1, female: 0, other: 2 } as Record<string, number>)[String(registerDto.gender || '')],
            // UserService.create sinh username duy nhất từ tên hiển thị nếu client không gửi.
            username: registerDto.username || undefined,
        };

        const { requireEmailVerification, exposeDebugCodes } = flags;
        const newUser = await this.userService.create(payload, { isVerified: !requireEmailVerification });

        if (!requireEmailVerification) {
            return this.issueTokens(newUser);
        }

        const identifier = payload.email || payload.phone;
        const verificationCode = this.createNumericCode(6);
        const expiresAt = this.addMinutes(10);
        await this.saveOtp(identifier!, verificationCode, 'verify', expiresAt);
        const otpDelivery = await this.sendOtp(identifier!, verificationCode, 'verify');

        if (!otpDelivery.sent) {
            if (exposeDebugCodes) {
                return {
                    message: 'Không gửi được OTP thật. Đang dùng mã demo trong môi trường phát triển.',
                    requiresVerification: true,
                    emailOrPhone: identifier,
                    otpSent: false,
                    otpChannel: 'debug',
                    otpReason: otpDelivery.reason,
                    otpError: otpDelivery.error,
                    verificationCode,
                };
            }

            await this.deleteOtp(identifier!, 'verify');
            await this.userService.deleteUnverifiedUser(newUser.userId);
            throw new BadRequestException(this.buildOtpFailureMessage(otpDelivery));
        }

        return {
            message: 'Đăng ký thành công. Vui lòng xác thực tài khoản bằng mã OTP.',
            requiresVerification: true,
            emailOrPhone: identifier,
            otpSent: otpDelivery.sent,
            otpChannel: otpDelivery.channel,
            otpDestination: otpDelivery.destination,
            otpReason: otpDelivery.reason,
            verificationCode: exposeDebugCodes ? verificationCode : undefined,
        };
    }

    async verifyRegistration(body: { emailOrPhone: string; code: string }) {
        const identifier = this.normalizeIdentifier(body?.emailOrPhone);
        await this.assertRateAllowed('verify-otp', identifier, 10);
        const valid = await this.consumeOtp(identifier, String(body?.code || '').trim(), 'verify');
        if (!valid) {
            throw new BadRequestException('Mã xác thực không hợp lệ hoặc đã hết hạn');
        }

        const user = await this.userService.findByEmailOrPhone(identifier);
        if (!user) {
            throw new NotFoundException('Tài khoản không tồn tại');
        }

        await this.userService.updateVerificationStatus(user.userId, true);
        const refreshed = await this.userService.findOne(user.userId);
        return {
            message: 'Xác thực thành công',
            ...(await this.issueTokens(refreshed || user)),
        };
    }

    async resendVerificationCode(body: { emailOrPhone: string }) {
        const identifier = this.normalizeIdentifier(body?.emailOrPhone);
        await this.assertRateAllowed('resend-otp', identifier, 5);
        const user = await this.userService.findByEmailOrPhone(identifier);
        if (!user) {
            throw new NotFoundException('Tài khoản không tồn tại');
        }

        if (user.isVerified) {
            throw new BadRequestException('Tài khoản đã được xác thực');
        }

        const { exposeDebugCodes } = await this.getAuthFlags();
        const verificationCode = this.createNumericCode(6);
        await this.saveOtp(identifier, verificationCode, 'verify', this.addMinutes(10));
        const otpDelivery = await this.sendOtp(identifier, verificationCode, 'verify');

        if (!otpDelivery.sent && exposeDebugCodes) {
            return {
                message: 'Không gửi được OTP thật. Đang dùng mã demo trong môi trường phát triển.',
                otpSent: false,
                otpChannel: 'debug',
                otpReason: otpDelivery.reason,
                otpError: otpDelivery.error,
                verificationCode,
            };
        }

        if (!otpDelivery.sent) {
            throw new BadRequestException(this.buildOtpFailureMessage(otpDelivery));
        }

        return {
            message: 'Mã xác thực mới đã được gửi',
            otpSent: true,
            otpChannel: otpDelivery.channel,
            otpDestination: otpDelivery.destination,
            otpReason: otpDelivery.reason,
            verificationCode: exposeDebugCodes ? verificationCode : undefined,
        };
    }

    async forgotPassword(body: { emailOrPhone: string }) {
        const identifier = this.normalizeIdentifier(body?.emailOrPhone);
        await this.assertRateAllowed('forgot-password', identifier, 5);
        const user = await this.userService.findByEmailOrPhone(identifier);
        if (!user) {
            return { message: 'Nếu tài khoản tồn tại, mã đặt lại mật khẩu đã được gửi', otpSent: true };
        }

        const { exposeDebugCodes } = await this.getAuthFlags();
        const resetCode = this.createNumericCode(6);
        await this.saveOtp(identifier, resetCode, 'reset', this.addMinutes(10));
        const otpDelivery = await this.sendOtp(identifier, resetCode, 'reset');

        if (!otpDelivery.sent && exposeDebugCodes) {
            return {
                message: 'Không gửi được OTP thật. Đang dùng mã demo trong môi trường phát triển.',
                otpSent: false,
                otpChannel: 'debug',
                otpReason: otpDelivery.reason,
                otpError: otpDelivery.error,
                resetCode,
            };
        }

        if (!otpDelivery.sent) {
            throw new BadRequestException(this.buildOtpFailureMessage(otpDelivery));
        }

        return {
            message: 'Mã đặt lại mật khẩu đã được gửi',
            otpSent: true,
            otpChannel: otpDelivery.channel,
            otpDestination: otpDelivery.destination,
            otpReason: otpDelivery.reason,
            resetCode: exposeDebugCodes ? resetCode : undefined,
        };
    }

    async resetPassword(body: { emailOrPhone: string; code: string; newPassword: string }) {
        const identifier = this.normalizeIdentifier(body?.emailOrPhone);
        await this.assertRateAllowed('reset-password', identifier, 5);
        const newPassword = assertPasswordPolicy(body?.newPassword);
        const valid = await this.consumeOtp(identifier, String(body?.code || '').trim(), 'reset');
        if (!valid) {
            throw new BadRequestException('Mã đặt lại mật khẩu không hợp lệ hoặc đã hết hạn');
        }
        const user = await this.userService.findByEmailOrPhone(identifier);
        if (!user) {
            throw new BadRequestException('Mã đặt lại mật khẩu không hợp lệ hoặc đã hết hạn');
        }
        await this.userService.updatePassword(user.userId, newPassword);
        // Đăng xuất mọi thiết bị đang dùng mật khẩu cũ.
        await this.userService.updateRefreshToken(user.userId, null);
        revokeChatUserSessions(user.userId, 'password_reset');
        return { message: 'Đặt lại mật khẩu thành công' };
    }

    async createDesktopPairingRequest() {
        const pairingId = AuthService.pairingCounter++;
        const pairing: PairingState = {
            pairingId,
            pairingCode: this.createPairingCode(6),
            secretToken: crypto.randomBytes(24).toString('hex'),
            status: 'pending',
            expiresAt: this.addMinutes(5),
        };
        AuthService.pairingMap.set(pairingId, pairing);
        return {
            pairingId,
            pairingCode: pairing.pairingCode,
            secretToken: pairing.secretToken,
            status: pairing.status,
            expiresAt: pairing.expiresAt,
            pollIntervalMs: 2000,
        };
    }

    async getDesktopPairingStatus(id: number, secret: string) {
        const pairing = AuthService.pairingMap.get(Number(id));
        if (!pairing || pairing.secretToken !== secret) {
            throw new NotFoundException('Không tìm thấy phiên ghép đăng nhập');
        }

        if (pairing.status === 'pending' && pairing.expiresAt.getTime() <= Date.now()) {
            pairing.status = 'expired';
        }

        if (pairing.status === 'approved' && pairing.accessToken && pairing.refreshToken && pairing.approvedUserId) {
            const user = await this.userService.findOne(pairing.approvedUserId);
            pairing.status = 'consumed';
            return {
                status: 'approved',
                accessToken: pairing.accessToken,
                refreshToken: pairing.refreshToken,
                user: user ? this.userService.toProfile(user) : null,
            };
        }

        return {
            status: pairing.status,
            expiresAt: pairing.expiresAt,
        };
    }

    async approveDesktopPairing(actorId: number, pairingCode: string) {
        const normalizedCode = String(pairingCode || '').trim().toUpperCase();
        const pairing = [...AuthService.pairingMap.values()].find((item) => item.pairingCode === normalizedCode);

        if (!pairing) {
            throw new NotFoundException('Mã đăng nhập máy tính không tồn tại');
        }

        if (pairing.status !== 'pending') {
            throw new BadRequestException(`Phiên ghép không còn hợp lệ (${pairing.status})`);
        }

        if (pairing.expiresAt.getTime() <= Date.now()) {
            pairing.status = 'expired';
            throw new BadRequestException('Mã đăng nhập máy tính đã hết hạn');
        }

        const actor = await this.userService.findOne(actorId);
        if (!actor) {
            throw new NotFoundException('Tài khoản không tồn tại');
        }

        const tokenData = await this.issueTokens(actor);
        pairing.status = 'approved';
        pairing.approvedUserId = actor.userId;
        pairing.accessToken = tokenData.accessToken;
        pairing.refreshToken = tokenData.refreshToken;

        return {
            message: 'Đã xác nhận đăng nhập máy tính từ điện thoại',
            pairingId: pairing.pairingId,
            pairingCode: pairing.pairingCode,
        };
    }

    private sanitizeFileName(name: string) {
        return String(name || 'file')
            .replace(/[^a-zA-Z0-9._-]/g, '-')
            .replace(/-+/g, '-')
            .slice(0, 120);
    }

    async getAvatarUploadUrl(actorId: number, body: { fileName: string; contentType: string }) {
        const safeName = this.sanitizeFileName(body?.fileName || `avatar-${Date.now()}.bin`);
        const relative = `/uploads/avatars/${actorId}/${Date.now()}-${safeName}`;
        return {
            uploadUrl: relative,
            fileUrl: relative,
            expiresIn: 900,
            contentType: body?.contentType || 'application/octet-stream',
            note: 'Local upload URL. Nếu cần S3 presigned URL mình có thể chuyển tiếp.',
        };
    }

    async uploadAvatarBase64(actorId: number, body: { fileName: string; contentType: string; base64Data: string }) {
        const { contentType, ext } = assertMediaUpload(body?.contentType, 'image');
        const buffer = decodeBase64Upload(body?.base64Data, UPLOAD_LIMITS.avatar);
        const outputName = buildMediaFileName(body?.fileName || 'avatar', ext);
        const { url: fileUrl } = await storeUpload({
            key: `uploads/avatars/${actorId}/${outputName}`,
            buffer,
            contentType,
        });

        const user = await this.userService.updateProfile(actorId, { avatarUrl: fileUrl });
        notifyWebRevalidate({ authorId: actorId, username: user?.username || null });
        emitSocialEvent('user:avatar-updated', {
            userId: actorId,
            avatarUrl: fileUrl,
            user: user ? this.userService.toProfile(user) : null,
        });

        return {
            message: 'Tải ảnh đại diện thành công',
            avatarUrl: fileUrl,
            mediaUrl: fileUrl,
            fileUrl,
            user: user ? this.userService.toProfile(user) : null,
            contentType,
        };
    }

    async me(userId: number) {
        const user = await this.userService.findOne(userId);
        if (!user) {
            throw new NotFoundException('Tài khoản không tồn tại');
        }
        return { user: this.userService.toProfile(user) };
    }

    async updateProfile(userId: number, body: any) {
        if (body?.fullName !== undefined && !String(body.fullName || '').trim()) {
            throw new BadRequestException('Tên hiển thị không được để trống');
        }
        const updated = await this.userService.updateProfile(userId, {
            displayName: body.fullName !== undefined ? String(body.fullName).trim().slice(0, 100) : undefined,
            avatarUrl: body.avatarUrl,
            sex: body.gender,
            dateOfBirth: body.dateOfBirth,
        });

        if (!updated) {
            throw new NotFoundException('Tài khoản không tồn tại');
        }
        // Tên/ảnh xuất hiện trên trang công khai (hồ sơ, bài viết) → làm mới ISR của web.
        notifyWebRevalidate({ authorId: userId, username: updated.username });

        return {
            message: 'Cập nhật hồ sơ thành công',
            user: this.userService.toProfile(updated),
        };
    }

    async refresh(refreshToken: string) {
        if (!refreshToken) {
            throw new UnauthorizedException('Missing refresh token');
        }

        let decoded: any;
        try {
            decoded = this.jwtService.verify(refreshToken, {
                secret: getRefreshTokenSecret(),
            });
        } catch (_error) {
            throw new UnauthorizedException('Refresh token không hợp lệ');
        }

        const user = await this.userService.findOne(decoded.id);
        // Token chỉ dùng được một lần (xoay vòng): tìm và xóa ngay khi refresh.
        if (!user || !(await this.userService.consumeRefreshToken(user.userId, refreshToken))) {
            throw new UnauthorizedException('Refresh token không hợp lệ');
        }
        try {
            this.assertAccountUsable(user);
        } catch (error) {
            await this.userService.updateRefreshToken(user.userId, null);
            throw error;
        }

        return this.issueTokens(user);
    }

    async logout(userId: number, refreshToken?: string) {
        // Có refresh token → chỉ đăng xuất thiết bị này; không có → đăng xuất mọi thiết bị.
        if (refreshToken) {
            await this.userService.revokeRefreshToken(userId, refreshToken);
        } else {
            await this.userService.updateRefreshToken(userId, null);
        }
        return { message: 'Đăng xuất thành công' };
    }

    async changePassword(userId: number, currentPassword: string, newPassword: string) {
        const user = await this.userService.findOne(userId);
        if (!user) {
            throw new NotFoundException('Tài khoản không tồn tại');
        }

        const matched = await this.userService.checkPassword(user, currentPassword);
        if (!matched) {
            throw new UnauthorizedException('Mật khẩu hiện tại không chính xác');
        }
        const nextPassword = assertPasswordPolicy(newPassword);

        await this.userService.updatePassword(userId, nextPassword);
        // Thu hồi phiên của mọi thiết bị, rồi cấp token mới cho thiết bị hiện tại.
        await this.userService.updateRefreshToken(userId, null);
        const tokens = await this.issueTokens(user);
        return { message: 'Đổi mật khẩu thành công', ...tokens };
    }
}
