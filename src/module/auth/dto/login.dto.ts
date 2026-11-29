import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Đăng nhập bằng một trong: emailOrPhone / email / phone / username. */
export class LoginDto {
  @IsOptional()
  @IsString()
  @MaxLength(254)
  emailOrPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(254)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  username?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  password!: string;
}
