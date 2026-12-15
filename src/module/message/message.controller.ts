import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { RateLimit } from '../../common/rate-limit/rate-limit';
import { MessageService } from "./message.service";
import { JwtAuthGuard } from "../../common/auth/jwt-auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";

@Controller('chat')
@UseGuards(JwtAuthGuard)
export class MessageController {
	constructor(private readonly messageService: MessageService) {}

	@Get('conversations/:id/messages')
	getConversationMessages(
		@CurrentUser() user: any,
		@Param('id') id: string,
		@Query('limit') limit?: string,
		@Query('beforeId') beforeId?: string,
		@Query('senderId') senderId?: string,
		@Query('type') type?: string,
		@Query('sentDate') sentDate?: string,
		@Query('q') q?: string,
	) {
		return this.messageService.listMessages(user.id, id, Number(limit || 30), beforeId, {
			senderId: senderId ? Number(senderId) : undefined,
			type,
			sentDate,
			q,
		});
	}

	@Get('conversations/:id/shared')
	getSharedConversationContent(@CurrentUser() user: any, @Param('id') id: string) {
		return this.messageService.getSharedConversationContent(user.id, id);
	}

	@RateLimit('message:send', 120, 60)
	@Post('conversations/:id/messages')
	sendMessage(@CurrentUser() user: any, @Param('id') id: string, @Body() body: any) {
		return this.messageService.sendMessage(user.id, id, body);
	}

	@Patch('conversations/:id/messages/read')
	markConversationRead(@CurrentUser() user: any, @Param('id') id: string, @Body() body?: { lastReadMessageId?: string }) {
		return this.messageService.markConversationRead(user.id, id, body?.lastReadMessageId || null);
	}

	@Post('conversations/:id/messages/upload-url')
	getMessageUploadUrl(@CurrentUser() user: any, @Param('id') id: string, @Body() body: any) {
		return this.messageService.getMessageUploadUrl(user.id, id, body);
	}

	@RateLimit('message:upload', 60, 600)
	@Post('conversations/:id/messages/upload-base64')
	uploadMessageBase64(@CurrentUser() user: any, @Param('id') id: string, @Body() body: any) {
		return this.messageService.uploadMessageBase64(user.id, id, body);
	}

	@Get('search/messages')
	searchMessages(@CurrentUser() user: any, @Query('q') q: string) {
		return this.messageService.searchMessages(user.id, q);
	}

	@Post('messages/:messageId/reaction')
	reactMessage(@CurrentUser() user: any, @Param('messageId') messageId: string, @Body() body: { type: string }) {
		return this.messageService.reactMessage(user.id, messageId, body?.type || 'like');
	}

	@Delete('messages/:messageId/reaction')
	removeMessageReaction(@CurrentUser() user: any, @Param('messageId') messageId: string) {
		return this.messageService.removeReaction(user.id, messageId);
	}

	@Patch('messages/:messageId/recall')
	recallMessage(@CurrentUser() user: any, @Param('messageId') messageId: string) {
		return this.messageService.recallMessage(user.id, messageId);
	}

	@Post('messages/:messageId/forward')
	forwardMessage(
		@CurrentUser() user: any,
		@Param('messageId') messageId: string,
		@Body() body: { targetConversationId: string },
	) {
		return this.messageService.forwardMessage(user.id, messageId, String(body?.targetConversationId));
	}

	@Delete('messages/:messageId')
	deleteMessage(@CurrentUser() user: any, @Param('messageId') messageId: string) {
		return this.messageService.deleteMessage(user, messageId);
	}

	@Patch('messages/:messageId/pin')
	pinMessage(@CurrentUser() user: any, @Param('messageId') messageId: string) {
		return this.messageService.pinMessage(user.id, messageId);
	}

	@Delete('messages/:messageId/pin')
	unpinMessage(@CurrentUser() user: any, @Param('messageId') messageId: string) {
		return this.messageService.unpinMessage(user.id, messageId);
	}

	@Delete('conversations/:id/messages')
	clearConversationMessages(@CurrentUser() user: any, @Param('id') id: string) {
		return this.messageService.clearConversationMessages(user.id, id);
	}
}
