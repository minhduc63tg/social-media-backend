import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Expo push token của một thiết bị. Một user có thể có nhiều thiết bị; mỗi token chỉ thuộc một user. */
@Entity('push_tokens')
export class PushToken {
  @PrimaryGeneratedColumn()
  id: number;

  @Index()
  @Column({ type: 'int' })
  userId: number;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 255 })
  token: string;

  @Column({ type: 'varchar', length: 16, default: 'unknown' })
  platform: string;

  @Column({ type: 'datetime' })
  createdAt: Date;

  @Column({ type: 'datetime' })
  lastSeenAt: Date;
}
