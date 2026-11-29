import { ExecutionContext, Injectable } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';

/**
 * Như JwtAuthGuard nhưng không bắt buộc: có Bearer token hợp lệ thì gắn request.user,
 * không có (hoặc token sai) thì vẫn cho qua với request.user = undefined.
 */
@Injectable()
export class OptionalJwtAuthGuard extends JwtAuthGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authorization = String(request.headers?.authorization || '');
    if (!authorization.startsWith('Bearer ')) return true;
    try {
      return await super.canActivate(context);
    } catch {
      request.user = undefined;
      return true;
    }
  }
}
