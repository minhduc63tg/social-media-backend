import { Column, Entity, PrimaryGeneratedColumn } from "typeorm";
import { UserRole } from "../../common/enum/user-role.enum";
import { UserStatus } from "../../common/enum/user-status.enum";

@Entity()
export class User {
    @PrimaryGeneratedColumn()
    userId: number;

    @Column({ type: 'varchar', length: 50, unique: true, nullable: true })
    username: string | null;

    @Column({ type: 'varchar', length: 100 })
    displayName: string;

    @Column({ type: 'tinyint', nullable: true })
    sex: number | null;

    @Column({ type: 'varchar', length: 100, unique: true, nullable: true })
    email: string | null;

    @Column({ type: "date", nullable: true })
    dateOfBirth: Date | null;

    @Column({ type: 'varchar', length: 20, nullable: true })
    phone: string | null;

    @Column({ type: 'varchar', length: 255, nullable: true })
    password: string | null;

    @Column({ type: 'varchar', length: 500, nullable: true })
    avatarUrl: string | null;

    @Column({ default: false })
    isVerified: boolean;

    @Column({ type: 'text', nullable: true })
    refreshToken: string | null;

    @Column({ default: true })
    privacyLastSeen: boolean;

    @Column({ default: true })
    privacyProfilePhoto: boolean;

    @Column({ default: true })
    allowFriendRequests: boolean;

    /** Cho phép công cụ tìm kiếm hiển thị hồ sơ (và bài công khai) trên web. */
    @Column({ default: true })
    allowSearchIndexing: boolean;

    /** Nhận câu hỏi ẩn danh trên trang cá nhân (G1). Mặc định tắt; chỉ có hiệu lực khi đủ 18 tuổi (profile-extras.ts). */
    @Column({ default: false })
    allowAnonymousQuestions: boolean;

    @Column({ type: 'varchar', length: 160, nullable: true })
    bio: string | null;

    /** Tối đa 5 liên kết, lưu JSON dạng text. */
    @Column({ type: 'simple-json', nullable: true })
    profileLinks: Array<{ title: string; url: string }> | null;

    @Column({ type: 'varchar', length: 20, nullable: true })
    profileTheme: string | null;

    @Column({ type: 'varchar', length: 80, nullable: true })
    nowPlaying: string | null;

    @Column({ default: true })
    notificationMessages: boolean;

    @Column({ default: true })
    notificationCalls: boolean;

    @Column({ type: 'datetime', nullable: true })
    lastActiveAt: Date | null;

    @Column({ type: 'datetime', nullable: true })
    lockedUntil: Date | null;

    @Column({ type: 'int', default: 0 })
    warningCount: number;

    @Column({ type: 'text', nullable: true })
    restrictionReason: string | null;

    @Column({
        type: "enum",
        enum: UserRole,
        default: UserRole.USER
    })
    role: UserRole;

    @Column({ type: 'text', nullable: true })
    permissions: string | null;

    @Column({
        type: "enum",
        enum: UserStatus,
        default: UserStatus.ACTIVE
    })
    status: UserStatus;
}
