/** Múi giờ dùng cho mọi lịch "theo ngày" (chuỗi lửa, Khoảnh khắc, Wrapped). */
export const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: VN_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Khóa ngày theo giờ Việt Nam: "YYYY-MM-DD". */
export function vnDayKey(date: Date = new Date()): string {
  return dayFormatter.format(date);
}

/** Khóa ngày liền trước (theo giờ Việt Nam). */
export function previousVnDayKey(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const utcNoon = Date.UTC(y, m - 1, d, 12);
  return vnDayKey(new Date(utcNoon - 24 * 3600 * 1000));
}

/** Bật/tắt toàn bộ job định kỳ (vd. tắt khi chạy nhiều bản backend). Mặc định bật. */
export const schedulerEnabled = () => String(process.env.SCHEDULER_ENABLED || '').toLowerCase() !== 'false';
