import { BadRequestException, Body, Controller, Get, Param, Put, Query, UseGuards } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { UserService } from "./user.service";
import { PostService } from "../post/post.service";
import { Friendship } from "../friendship/friendship.entity";
import { BlockedUser } from "../friendship/blocked-user.entity";
import { FriendshipStatus } from "../../common/enum/friendship-status.enum";
import { JwtAuthGuard } from "../../common/auth/jwt-auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { notifyWebRevalidate } from "../../common/utils/web-revalidate";
import { isPresenceHidden, setPresenceHidden } from "../../common/socket/chat-socket";
import { acceptsQuestions, askEligibility, parseProfileExtras, publicProfileExtras } from "./profile-extras";
import { User } from "./user.entity";

@Controller('social')
export class UserController {
    constructor(
        private userService: UserService,
        private postService: PostService,
        @InjectRepository(Friendship, 'mariadb')
        private readonly friendshipRepo: Repository<Friendship>,
        @InjectRepository(BlockedUser, 'mariadb')
        private readonly blockedUserRepo: Repository<BlockedUser>,
    ) { }

    private toSettings(user: User | null) {
        const { bio, nowPlaying, profileTheme, profileLinks } = publicProfileExtras(user);
        return {
            privacyLastSeen: Boolean(user?.privacyLastSeen),
            privacyProfilePhoto: Boolean(user?.privacyProfilePhoto),
            allowFriendRequests: Boolean(user?.allowFriendRequests),
            notificationMessages: Boolean(user?.notificationMessages),
            notificationCalls: Boolean(user?.notificationCalls),
            allowSearchIndexing: user?.allowSearchIndexing !== false,
            // Giá trị đang có hiệu lực (đã xét tuổi), không phải cờ thô trong DB.
            allowAnonymousQuestions: acceptsQuestions(user),
            /** ok | missing_dob | under_age — để client giải thích vì sao không bật được. */
            anonymousQuestionsEligibility: askEligibility(user),
            bio,
            nowPlaying,
            profileTheme,
            profileLinks,
            updatedAt: new Date(),
        };
    }

    @UseGuards(JwtAuthGuard)
    @Get('settings')
    async getSettings(@CurrentUser() user: any) {
        const profile = await this.userService.findOne(user.id);
        return {
            settings: this.toSettings(profile),
        };
    }

    /** Kiểm tra username còn trống (gợi ý khi người dùng gõ). */
    @UseGuards(JwtAuthGuard)
    @Get('username/check')
    async checkUsername(@CurrentUser() user: any, @Query('username') username: string) {
        try {
            const normalized = this.userService.assertUsernameAllowed(username);
            const available = await this.userService.isUsernameAvailable(normalized, Number(user.id));
            return { username: normalized, valid: true, available };
        } catch (error) {
            return { username: String(username || ''), valid: false, available: false, message: error instanceof Error ? error.message : 'Username không hợp lệ' };
        }
    }

    @UseGuards(JwtAuthGuard)
    @Put('username')
    async changeUsername(@CurrentUser() user: any, @Body() body: { username?: string }) {
        const before = await this.userService.findOne(Number(user.id));
        const updated = await this.userService.changeUsername(Number(user.id), String(body?.username || ''));
        // Làm mới trang hồ sơ cũ (giờ 404) và mới trên web.
        notifyWebRevalidate({ authorId: updated.userId, username: before?.username || null });
        notifyWebRevalidate({ authorId: updated.userId, username: updated.username });
        return { message: 'Đã đổi username', user: this.userService.toProfile(updated) };
    }

    @UseGuards(JwtAuthGuard)
    @Get('users/search')
    async searchUsers(@CurrentUser() user: any, @Query('q') q: string) {
        const users = await this.userService.searchUsers(q || '', user.id);
        return {
            users: users.map((u) => ({
                userId: u.userId,
                username: u.username || null,
                displayName: u.displayName,
                avatarUrl: u.avatarUrl || null,
                role: u.role,
            })),
        };
    }

    @UseGuards(JwtAuthGuard)
    @Get('users/:id/profile')
    async getUserPublicProfile(@CurrentUser() user: any, @Param('id') id: string) {
        const targetId = Number(id);
        const currentId = Number(user.id);

        const profile = await this.userService.findOne(targetId);
        if (!profile) {
            return { user: null, relationship: { status: 'none', friendshipId: null, requestedByMe: false, isBlockedByMe: false, isBlockedMe: false } };
        }

        const userDto = {
            userId: profile.userId,
            username: profile.username || null,
            displayName: profile.displayName,
            avatarUrl: profile.avatarUrl || null,
            role: profile.role,
            isVerified: profile.isVerified,
            lastActiveAt: isPresenceHidden(profile.userId) && profile.userId !== Number(user.id) ? null : profile.lastActiveAt || null,
            ...publicProfileExtras(profile),
        };

        if (targetId === currentId) {
            return { user: userDto, relationship: { status: 'self', friendshipId: null, requestedByMe: false, isBlockedByMe: false, isBlockedMe: false } };
        }

        const [a, b] = currentId < targetId ? [currentId, targetId] : [targetId, currentId];
        const friendship = await this.friendshipRepo.findOne({ where: { userId1: a, userId2: b } });
        const blockedByMe = await this.blockedUserRepo.findOne({ where: { blockerId: currentId, blockedUserId: targetId } });
        const blockedMe = await this.blockedUserRepo.findOne({ where: { blockerId: targetId, blockedUserId: currentId } });

        let status = 'none';
        if (friendship?.status === FriendshipStatus.ACCEPTED) {
            status = 'friends';
        } else if (friendship?.status === FriendshipStatus.PENDING) {
            status = friendship.requesterId === currentId ? 'pending_sent' : 'pending_received';
        }

        return {
            user: userDto,
            relationship: {
                status,
                friendshipId: friendship?.id ?? null,
                requestedByMe: friendship?.requesterId === currentId,
                isBlockedByMe: Boolean(blockedByMe),
                isBlockedMe: Boolean(blockedMe),
            },
        };
    }

    @UseGuards(JwtAuthGuard)
    @Get('users/:id')
    async getUserProfile(@CurrentUser() user: any, @Param('id') id: string) {
        const profile = await this.userService.findOne(Number(id));
        if (!profile) {
            return { user: null };
        }
        return {
            user: {
                userId: profile.userId,
                username: profile.username || null,
                displayName: profile.displayName,
                avatarUrl: profile.avatarUrl || null,
                role: profile.role,
                isVerified: profile.isVerified,
                lastActiveAt: isPresenceHidden(profile.userId) && profile.userId !== Number(user.id) ? null : profile.lastActiveAt || null,
            },
        };
    }

    @UseGuards(JwtAuthGuard)
    @Put('users/profile')
    async updateUserProfile(@CurrentUser() user: any, @Body() body: any) {
        await this.userService.updateProfile(user.id, {
            displayName: body?.displayName,
            avatarUrl: body?.avatarUrl,
            sex: body?.sex,
            dateOfBirth: body?.dateOfBirth,
        });
        const updated = await this.userService.findOne(user.id);
        return {
            message: 'Cập nhật hồ sơ thành công',
            user: {
                userId: updated?.userId,
                displayName: updated?.displayName,
                avatarUrl: updated?.avatarUrl || null,
                role: updated?.role,
            },
        };
    }

    @UseGuards(JwtAuthGuard)
    @Get('users/:id/posts')
    async getUserPosts(@CurrentUser() user: any, @Param('id') id: string, @Query('limit') limit?: string) {
        return this.postService.listUserPosts(Number(id), user, Number(limit || 20));
    }

    @UseGuards(JwtAuthGuard)
    @Put('settings')
    async saveSettings(@CurrentUser() user: any, @Body() body: any) {
        const current = await this.userService.findOne(user.id);
        if (!current) {
            return { message: 'Không tìm thấy tài khoản' };
        }
        const extras = parseProfileExtras(body);
        if (body?.allowAnonymousQuestions) {
            const eligibility = askEligibility(current);
            if (eligibility === 'missing_dob') throw new BadRequestException('Hãy cập nhật ngày sinh trong hồ sơ trước khi bật nhận câu hỏi ẩn danh');
            if (eligibility === 'under_age') throw new BadRequestException('Bạn cần đủ 18 tuổi để nhận câu hỏi ẩn danh');
        }
        await this.userService.updateProfileExtras(user.id, extras);
        await this.userService.updateSettings(user.id, {
            privacyLastSeen: body?.privacyLastSeen,
            privacyProfilePhoto: body?.privacyProfilePhoto,
            allowFriendRequests: body?.allowFriendRequests,
            notificationMessages: body?.notificationMessages,
            notificationCalls: body?.notificationCalls,
            allowSearchIndexing: body?.allowSearchIndexing,
            allowAnonymousQuestions: body?.allowAnonymousQuestions,
        });

        const updated = await this.userService.findOne(user.id);
        setPresenceHidden(Number(user.id), updated?.privacyLastSeen === false);
        if (body?.allowSearchIndexing !== undefined || body?.privacyProfilePhoto !== undefined || body?.allowAnonymousQuestions !== undefined || Object.keys(extras).length) {
            notifyWebRevalidate({ authorId: Number(user.id), username: updated?.username || null });
        }
        return {
            message: 'Cập nhật cài đặt thành công',
            settings: this.toSettings(updated),
        };
    }


}