import { IsString, IsNotEmpty, IsIn } from "class-validator";
import { Transform } from "class-transformer";

// Danh sách ngôn ngữ hỗ trợ — thêm vào đây khi muốn mở rộng
export const SUPPORTED_LANGUAGES = [
  "Tiếng Việt",
  "Tiếng Anh",
  "Tiếng Nhật",
  "Tiếng Hàn",
  "Tiếng Trung",
] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/** App gửi mã ngôn ngữ (vi, en...) → đổi sang tên mà prompt dùng. */
const LANGUAGE_BY_CODE: Record<string, SupportedLanguage> = {
  vi: "Tiếng Việt",
  en: "Tiếng Anh",
  ja: "Tiếng Nhật",
  ko: "Tiếng Hàn",
  zh: "Tiếng Trung",
};

export class TranslateMessageDto {
  @IsString()
  @IsNotEmpty()
  text: string;

  @Transform(({ value }) => LANGUAGE_BY_CODE[String(value || "").trim().toLowerCase()] ?? value)
  @IsString()
  @IsNotEmpty()
  @IsIn(SUPPORTED_LANGUAGES, {
    message: `targetLanguage phải là một trong: ${SUPPORTED_LANGUAGES.join(", ")}`,
  })
  targetLanguage: SupportedLanguage;
}
