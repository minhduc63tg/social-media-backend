import { Injectable, BadRequestException, UnauthorizedException } from "@nestjs/common";
import { User } from "./user.entity";
import { RegisterDto } from "../auth/dto/register.dto";
import { InjectRepository } from "@nestjs/typeorm";
import { ILike, In, Repository } from "typeorm";
import { UserStatus } from "../../common/enum/user-status.enum";
import { UserRole } from "../../common/enum/user-role.enum";
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { RefreshToken } from "../auth/refresh-token.entity";
import {
    RESERVED_USERNAMES,
    isValidUsernameFormat,
    normalizeUsernameInput,
    usernameBaseFrom,
} from "../../common/utils/slugify";
import { ageFrom, ASK_MIN_AGE, type ProfileExtrasInput } from "./profile-extras";

@Injectable()
export class UserService {
    constructor(
        @InjectRepository(User, 'mariadb')
        private readonly usersRepository: Repository<User>,
        @InjectRepository(RefreshToken, 'mariadb')
        private readonly refreshTokenRepository: Repository<RefreshToken>,
    ) { }

    private static readonly MAX_SESSIONS_PER_USER = 10;

    private hashRefreshToken(token: string) {
        return createHash('sha256').update(String(token || '')).digest('hex');
    }

    /** Lưu refresh token của một thiết bị (chỉ lưu hash); giữ tối đa 10 phiên mới nhất. */
    async storeRefreshToken(userId: number, token: string, expiresAt: Date): Promise<void> {
        await this.refreshTokenRepository.save(this.refreshTokenRepository.create({
            userId,
            tokenHash: this.hashRefreshToken(token),
            expiresAt,
        }));
        const rows = await this.refreshTokenRepository.find({ where: { userId }, order: { createdAt: 'DESC', id: 'DESC' } });
        const now = Date.now();
        const stale = rows.filter((row, index) => index >= UserService.MAX_SESSIONS_PER_USER || new Date(row.expiresAt).getTime() <= now);
        if (stale.length) await this.refreshTokenRepository.delete(stale.map((row) => row.id));
    }

    /** Kiểm tra và tiêu thụ refresh token (dùng một lần). Hỗ trợ token cũ lưu ở cột users.refreshToken. */
    async consumeRefreshToken(userId: number, token: string): Promise<boolean> {
        const row = await this.refreshTokenRepository.findOne({ where: { userId, tokenHash: this.hashRefreshToken(token) } });
        if (row) {
            await this.refreshTokenRepository.delete(row.id);
            return new Date(row.expiresAt).getTime() > Date.now();
        }
        const user = await this.findOne(userId);
        if (user?.refreshToken && user.refreshToken === token) {
            await this.usersRepository.update({ userId }, { refreshToken: null });
            return true;
        }
        return false;
    }

    async revokeRefreshToken(userId: number, token: string): Promise<void> {
        await this.refreshTokenRepository.delete({ userId, tokenHash: this.hashRefreshToken(token) });
    }

    async findOne(userId: number): Promise<User | null> {
        return this.usersRepository.findOne({ where: { userId } });
    }

    async getAvatarMap(userIds: number[]): Promise<Map<number, string | null>> {
        const ids = Array.from(new Set((userIds || []).map((id) => Number(id)).filter((id) => id > 0)));
        const map = new Map<number, string | null>();
        if (!ids.length) return map;
        const rows = await this.usersRepository.find({
            where: { userId: In(ids) },
            select: ['userId', 'avatarUrl'],
        });
        for (const row of rows) {
            map.set(Number(row.userId), row.avatarUrl || null);
        }
        return map;
    }

    async findOneByUsername(username: string): Promise<User | null> {
        const value = String(username || '').trim();
        if (!value) return null;
        // Username lưu chữ thường; vẫn thử nguyên văn cho tài khoản cũ (vd. admin tạo tay).
        return (await this.usersRepository.findOne({ where: { username: value.toLowerCase() } }))
            || (value !== value.toLowerCase() ? this.usersRepository.findOne({ where: { username: value } }) : null);
    }

    /** Username chưa ai dùng (không phân biệt hoa thường), bỏ qua `exceptUserId`. */
    async isUsernameAvailable(username: string, exceptUserId?: number): Promise<boolean> {
        const existing = await this.usersRepository.findOne({ where: { username: ILike(username) }, select: ['userId'] });
        return !existing || (exceptUserId !== undefined && Number(existing.userId) === Number(exceptUserId));
    }

    /** Sinh username duy nhất từ tên/email: "Nguyễn An" → "nguyenan", trùng thì thêm số. */
    async generateUniqueUsername(source: string, exceptUserId?: number): Promise<string> {
        const base = usernameBaseFrom(source);
        if (await this.isUsernameAvailable(base, exceptUserId)) return base;
        for (let i = 1; i < 50; i++) {
            const suffix = String(i < 10 ? i : Math.floor(Math.random() * 9000) + 1000);
            const candidate = `${base.slice(0, 30 - suffix.length)}${suffix}`;
            if (await this.isUsernameAvailable(candidate, exceptUserId)) return candidate;
        }
        return `${base.slice(0, 20)}${Date.now().toString(36)}`.slice(0, 30);
    }

    /** Kiểm tra username người dùng tự chọn; trả về dạng đã chuẩn hóa. */
    assertUsernameAllowed(raw: string): string {
        const username = String(raw || '').trim().replace(/^@+/, '').toLowerCase();
        if (!isValidUsernameFormat(username)) {
            throw new BadRequestException('Username dài 3–30 ký tự, chỉ gồm chữ thường không dấu, số, dấu chấm (.) và gạch dưới (_), không bắt đầu/kết thúc bằng dấu chấm.');
        }
        if (RESERVED_USERNAMES.has(username)) {
            throw new BadRequestException('Username này đã được hệ thống giữ, vui lòng chọn tên khác.');
        }
        return username;
    }

    async changeUsername(userId: number, raw: string): Promise<User> {
        const username = this.assertUsernameAllowed(raw);
        const user = await this.findOne(userId);
        if (!user) throw new BadRequestException('Tài khoản không tồn tại');
        if (String(user.username || '') === username) return user;
        if (!(await this.isUsernameAvailable(username, userId))) {
            throw new BadRequestException('Username đã có người dùng');
        }
        await this.usersRepository.update({ userId }, { username });
        return (await this.findOne(userId))!;
    }

    async findOneByEmail(email: string): Promise<User | null> {
        return this.usersRepository.findOne({ where: { email } });
    }

    async findOneByPhone(phone: string): Promise<User | null> {
        return this.usersRepository.findOne({ where: { phone } });
    }

    async findByEmailOrPhone(identifier: string): Promise<User | null> {
        const normalized = String(identifier || '').trim().toLowerCase();
        const byEmail = await this.findOneByEmail(normalized);
        if (byEmail) return byEmail;
        return this.findOneByPhone(String(identifier || '').trim());
    }

    async searchUsers(keyword: string, viewerUserId: number): Promise<User[]> {
        const q = String(keyword || '').trim();
        if (!q) return [];

        return this.usersRepository.find({
            where: [
                { displayName: ILike(`%${q}%`) },
                { email: ILike(`%${q}%`) },
                { phone: ILike(`%${q}%`) },
                { username: ILike(`%${q}%`) },
            ],
            take: 30,
        }).then((rows) => rows.filter((item) => item.userId !== viewerUserId));
    }

    /** Truyền null để thu hồi toàn bộ phiên đăng nhập của user (mọi thiết bị). */
    async updateRefreshToken(userId: number, refreshToken: string | null): Promise<void> {
        await this.usersRepository.update({ userId }, { refreshToken: refreshToken || null });
        if (!refreshToken) await this.refreshTokenRepository.delete({ userId });
    }

    async updateProfile(userId: number, payload: Partial<Pick<User, 'displayName' | 'avatarUrl' | 'sex' | 'dateOfBirth'>>): Promise<User | null> {
        await this.usersRepository.update({ userId }, payload);
        return this.findOne(userId);
    }

    async updateSettings(
        userId: number,
        payload: Partial<
            Pick<User, 'privacyLastSeen' | 'privacyProfilePhoto' | 'allowFriendRequests' | 'notificationMessages' | 'notificationCalls' | 'allowSearchIndexing' | 'allowAnonymousQuestions'>
        >,
    ): Promise<User | null> {
        const next: any = {};
        for (const [key, value] of Object.entries(payload || {})) {
            if (value !== undefined) {
                next[key] = Boolean(value);
            }
        }

        if (Object.keys(next).length > 0) {
            await this.usersRepository.update({ userId }, next);
        }

        return this.findOne(userId);
    }

    /** Lưu phần link-in-bio đã qua parseProfileExtras. */
    async updateProfileExtras(userId: number, extras: ProfileExtrasInput): Promise<void> {
        if (Object.keys(extras).length) await this.usersRepository.update({ userId }, extras as any);
    }

    /** User đã tắt "Hiện trạng thái hoạt động" (nạp vào bộ nhớ khi khởi động). */
    async listPresenceHiddenUserIds(): Promise<number[]> {
        const rows = await this.usersRepository.find({ where: { privacyLastSeen: false }, select: ['userId'] });
        return rows.map((r) => Number(r.userId));
    }

    async touchActivity(userId: number): Promise<void> {
        if (!userId) return;
        await this.usersRepository.update({ userId }, { lastActiveAt: new Date() });
    }

    async updatePassword(userId: number, plainPassword: string): Promise<void> {
        const hashed = await bcrypt.hash(plainPassword, 10);
        await this.usersRepository.update({ userId }, { password: hashed });
    }

    async updatePasswordByIdentifier(identifier: string, plainPassword: string): Promise<void> {
        const user = await this.findByEmailOrPhone(identifier);
        if (!user) {
            throw new BadRequestException('Tài khoản không tồn tại');
        }
        await this.updatePassword(user.userId, plainPassword);
    }

    /** Xác thực chủ sở hữu email qua bên thứ ba: xóa mật khẩu và phiên cũ do người khác có thể đã đặt. */
    async resetCredentialsForVerifiedOwner(userId: number): Promise<void> {
        await this.usersRepository.update({ userId }, { password: null, refreshToken: null, isVerified: true });
        await this.refreshTokenRepository.delete({ userId });
    }

    async updateVerificationStatus(userId: number, isVerified: boolean): Promise<void> {
        await this.usersRepository.update({ userId }, { isVerified: Boolean(isVerified) });
    }

    async deleteUnverifiedUser(userId: number): Promise<void> {
        await this.usersRepository.delete({ userId, isVerified: false });
    }

    async checkPassword(user: User, plainPassword: string): Promise<boolean> {
        if (!user?.password) return false;
        return bcrypt.compare(plainPassword, user.password);
    }

    async create(registerDto: RegisterDto, options?: { isVerified?: boolean }): Promise<User> {
        const existingUser = registerDto.email ? await this.findOneByEmail(registerDto.email) : null;
        if (existingUser) {
            throw new BadRequestException('Email already exists');
        }

        if (registerDto.phone) {
            const existingPhone = await this.findOneByPhone(registerDto.phone);
            if (existingPhone) {
                throw new BadRequestException('Phone already exists');
            }
        }

        const passwordHash = registerDto.password ? await bcrypt.hash(registerDto.password, 10) : null;
        // Dùng username client gửi nếu hợp lệ và còn trống; nếu không thì sinh từ tên/email.
        const requested = normalizeUsernameInput(registerDto.username || '');
        const generatedUsername = requested && isValidUsernameFormat(requested) && !RESERVED_USERNAMES.has(requested)
            && await this.isUsernameAvailable(requested)
            ? requested
            : await this.generateUniqueUsername(registerDto.displayName || registerDto.fullName || registerDto.email || 'user');

        const user = this.usersRepository.create({
            email: registerDto.email,
            password: passwordHash,
            username: generatedUsername,
            displayName: registerDto.displayName || generatedUsername,
            sex: registerDto.sex,
            dateOfBirth: registerDto.dateOfBirth,
            phone: registerDto.phone,
            avatarUrl: registerDto.avatarUrl || '',
            isVerified: options?.isVerified ?? true,
            // Dưới 18 tuổi: mặc định không cho công cụ tìm kiếm hiển thị hồ sơ.
            allowSearchIndexing: (ageFrom(registerDto.dateOfBirth) ?? ASK_MIN_AGE) >= ASK_MIN_AGE,
            refreshToken: null,
            role: UserRole.USER,
            status: UserStatus.ACTIVE,
        });

        return this.usersRepository.save(user);
    }

    toProfile(user: User) {
        return {
            id: user.userId,
            username: user.username,
            allowSearchIndexing: user.allowSearchIndexing !== false,
            email: user.email || null,
            phone: user.phone || null,
            fullName: user.displayName,
            dateOfBirth: user.dateOfBirth || null,
            gender: user.sex ?? null,
            role: String(user.role || '').toLowerCase(),
            accountStatus: String(user.status || '').toLowerCase(),
            avatarUrl: user.avatarUrl || null,
            isVerified: Boolean(user.isVerified),
            lockedUntil: user.lockedUntil || null,
            warningCount: Number(user.warningCount || 0),
            restrictionReason: user.restrictionReason || null,
            permissions: typeof (user as any).permissions === 'string'
                ? (user as any).permissions.split(',').map((item: string) => item.trim()).filter(Boolean)
                : [],
        };
    }
}
