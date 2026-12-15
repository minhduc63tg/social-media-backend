import { Server, Socket } from "socket.io";
import { isPublicVisibility } from "../social/visibility";
import * as jwt from "jsonwebtoken";
import { getAccessTokenSecret } from "../auth/jwt-secrets";

let chatSocketServer: Server | null = null;
const onlineSocketsByUser = new Map<number, Set<string>>();
const lastActiveByUser = new Map<number, Date>();
const revokedSocketUsers = new Map<number, string>();

const STAFF_ROOM = "role:staff";

/**
 * Kiểm tra tài khoản khi socket kết nối (gắn từ main.ts qua setSocketUserResolver).
 * Trả về null nếu tài khoản không còn khả dụng.
 */
export type SocketUserInfo = { userId: number; role: string };
type SocketUserResolver = (userId: number) => Promise<SocketUserInfo | null>;
type MembershipChecker = (conversationId: string, userId: number) => Promise<boolean>;

let socketUserResolver: SocketUserResolver | null = null;
let membershipChecker: MembershipChecker | null = null;

export const setSocketUserResolver = (resolver: SocketUserResolver) => {
  socketUserResolver = resolver;
};

// ── Quyền riêng tư trạng thái hoạt động (privacyLastSeen) ─────────────────────
/** User đã tắt "Hiện trạng thái hoạt động": không ai (trừ chính họ) thấy online/lần cuối hoạt động. */
const presenceHiddenUsers = new Set<number>();
export const setPresenceHidden = (userId: number, hidden: boolean) => {
  if (hidden) presenceHiddenUsers.add(Number(userId));
  else presenceHiddenUsers.delete(Number(userId));
};
export const isPresenceHidden = (userId: number) => presenceHiddenUsers.has(Number(userId));

/**
 * Ai được nhận cập nhật trạng thái của một user: bạn bè + người chung hội thoại.
 * Chưa cấu hình (test) → không phát cho ai (an toàn hơn phát toàn cục như trước).
 */
type PresenceAudienceResolver = (userId: number) => Promise<number[]>;
/** Hai user có chung hội thoại không (để biết có "gọi được" nhau không, kể cả khi ẩn trạng thái). */
type SharedConversationChecker = (a: number, b: number) => Promise<boolean>;
/** Ghi lần cuối hoạt động vào DB khi user ngắt hẳn kết nối. */
type PresencePersister = (userId: number, at: Date) => Promise<void>;
let presenceAudienceResolver: PresenceAudienceResolver | null = null;
let sharedConversationChecker: SharedConversationChecker | null = null;
let presencePersister: PresencePersister | null = null;
export const setPresenceAudienceResolver = (resolver: PresenceAudienceResolver) => {
  presenceAudienceResolver = resolver;
};
export const setSharedConversationChecker = (checker: SharedConversationChecker) => {
  sharedConversationChecker = checker;
};
export const setPresencePersister = (persister: PresencePersister) => {
  presencePersister = persister;
};

export const setMembershipChecker = (checker: MembershipChecker) => {
  membershipChecker = checker;
};

// Cache kết quả kiểm tra thành viên để không truy vấn DB cho mỗi ICE candidate.
const MEMBERSHIP_CACHE_TTL_MS = 30_000;
const membershipCache = new Map<string, { ok: boolean; at: number }>();

const isConversationMember = async (conversationId: string, userId: number) => {
  const id = String(conversationId || "").trim();
  if (!id || !userId || !membershipChecker) return false;
  const key = `${id}:${userId}`;
  const cached = membershipCache.get(key);
  if (cached && Date.now() - cached.at < MEMBERSHIP_CACHE_TTL_MS) return cached.ok;
  let ok = false;
  try {
    ok = await membershipChecker(id, userId);
  } catch {
    ok = false;
  }
  membershipCache.set(key, { ok, at: Date.now() });
  if (membershipCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of membershipCache) {
      if (now - v.at >= MEMBERSHIP_CACHE_TTL_MS) membershipCache.delete(k);
    }
  }
  return ok;
};

/** Gọi khi thành viên hội thoại thay đổi để cache không giữ quyền cũ. */
export const invalidateConversationMembership = (conversationId?: string) => {
  const id = String(conversationId || "").trim();
  if (!id) {
    membershipCache.clear();
    return;
  }
  for (const key of membershipCache.keys()) {
    if (key.startsWith(`${id}:`)) membershipCache.delete(key);
  }
};

/** Đẩy user (hoặc mọi người khi userId bỏ trống) ra khỏi room hội thoại và xóa cache quyền. */
export const removeFromConversationRoom = (conversationId: string, userId?: number) => {
  const id = String(conversationId || "").trim();
  if (!id) return;
  invalidateConversationMembership(id);
  const rooms = [id, `conversation:${id}`];
  if (userId) {
    chatSocketServer?.in(`user:${Number(userId)}`).socketsLeave(rooms);
  } else {
    chatSocketServer?.in(rooms).socketsLeave(rooms);
  }
};

type ActiveCallInfo = {
  conversationId: string;
  mode: "private" | "group";
  peerIds: Set<number>;
};
const activeCallByUser = new Map<number, ActiveCallInfo>();
type ActiveCallRoom = {
  conversationId: string;
  roomId: string;
  mode: "private" | "group";
  callType: "voice" | "video";
  initiatorId?: number;
  participants: Map<
    number,
    {
      userId: number;
      joinedAt: number;
      micMuted?: boolean;
      cameraOff?: boolean;
    }
  >;
  createdAt: number;
  updatedAt: number;
};
const activeCallRooms = new Map<string, ActiveCallRoom>();

// Tên phòng Jitsi an toàn (chỉ ký tự hợp lệ).
const sanitizeRoomName = (input: string): string =>
  String(input || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "") || `zchat-${Date.now()}`;

export const setChatSocketServer = (server: Server) => {
  chatSocketServer = server;
};

export const getChatSocketServer = () => chatSocketServer;

export const emitToConversation = (
  conversationId: string,
  eventName: string,
  payload: any,
) => {
  const id = String(conversationId || "").trim();
  if (!id) return;
  chatSocketServer?.to(id).to(`conversation:${id}`).emit(eventName, payload);
};

export const emitToUser = (userId: number, eventName: string, payload: any) => {
  chatSocketServer?.to(`user:${Number(userId)}`).emit(eventName, payload);
};

/** Chỉ gửi cho admin/moderator đang kết nối. */
export const emitToStaff = (eventName: string, payload: any) => {
  chatSocketServer?.to(STAFF_ROOM).emit(eventName, payload);
};

export const revokeChatUserSessions = (userId: number, reason: string) => {
  const id = Number(userId || 0);
  if (!id) return;
  revokedSocketUsers.set(id, reason);
  chatSocketServer?.to(`user:${id}`).emit("auth:revoked", { userId: id, reason });
  chatSocketServer?.in(`user:${id}`).disconnectSockets(true);
  onlineSocketsByUser.delete(id);
  lastActiveByUser.set(id, new Date());
  broadcastPresence(id, false);
};

export const clearChatUserRevocation = (userId: number) => {
  revokedSocketUsers.delete(Number(userId || 0));
};

/** Broadcast tới mọi socket đã đăng nhập. Không dùng cho dữ liệu nhạy cảm. */
export const emitSocialEvent = (eventName: string, payload: any) => {
  chatSocketServer?.emit(eventName, payload);
};

/**
 * Phát event bài viết theo mức hiển thị:
 * - Bài công khai đã đăng: broadcast như cũ.
 * - Bài private/ẩn/xóa: payload đầy đủ chỉ gửi tác giả + staff; người khác chỉ nhận post:deleted để gỡ khỏi feed.
 */
export const emitPostEvent = (
  eventName: string,
  post: { id?: string; _id?: unknown; authorId?: number; status?: string; visibility?: string },
  payload: any,
) => {
  const isPublic =
    String(post?.status || "published") === "published" &&
    isPublicVisibility(post?.visibility);
  if (isPublic) {
    emitSocialEvent(eventName, payload);
    return;
  }
  if (post?.authorId) emitToUser(Number(post.authorId), eventName, payload);
  emitToStaff(eventName, payload);
  const postId = String(post?.id ?? post?._id ?? "");
  if (eventName === "post:updated" && postId) {
    emitSocialEvent("post:deleted", { postId, actorId: payload?.actorId ?? null });
  }
};

export const isChatUserOnline = (userId: number) =>
  Boolean(onlineSocketsByUser.get(Number(userId))?.size);

export const getChatUserLastActiveAt = (userId: number) =>
  lastActiveByUser.get(Number(userId)) || null;

/**
 * Phát trạng thái hoạt động chỉ tới bạn bè + người chung hội thoại (trước đây phát cho MỌI socket),
 * và không phát gì nếu user đã tắt "Hiện trạng thái hoạt động".
 */
const broadcastPresence = (userId: number, online: boolean) => {
  if (!chatSocketServer || isPresenceHidden(userId) || !presenceAudienceResolver) return;
  const payload = {
    userId,
    online,
    lastActiveAt: (getChatUserLastActiveAt(userId) || new Date()).toISOString(),
  };
  void presenceAudienceResolver(userId)
    .then((audience) => {
      const rooms = Array.from(new Set(audience.map(Number).filter((id) => id > 0 && id !== userId))).map((id) => `user:${id}`);
      if (rooms.length) chatSocketServer?.to(rooms).emit("presence:updated", payload);
    })
    .catch(() => undefined);
};

/**
 * Trả lời presence:check:
 * - `online`/`lastActiveAt`: để HIỂN THỊ — ẩn nếu mục tiêu tắt trạng thái hoặc người hỏi không phải bạn/người chung hội thoại;
 * - `reachable`: để GỌI ĐIỆN — mục tiêu đang có kết nối và hai người có chung hội thoại (không lộ thời điểm hoạt động).
 */
export const resolvePresenceFor = async (viewerId: number, targetUserId: number) => {
  const online = isChatUserOnline(targetUserId);
  if (!targetUserId) return { userId: 0, online: false, lastActiveAt: null, hidden: true, reachable: false };
  if (viewerId === targetUserId) {
    return { userId: targetUserId, online, lastActiveAt: (getChatUserLastActiveAt(targetUserId) || new Date()).toISOString(), hidden: false, reachable: online };
  }
  const [inAudience, shares] = await Promise.all([
    presenceAudienceResolver ? presenceAudienceResolver(targetUserId).then((ids) => ids.map(Number).includes(Number(viewerId))) : Promise.resolve(false),
    sharedConversationChecker ? sharedConversationChecker(viewerId, targetUserId) : Promise.resolve(false),
  ]);
  const canSee = inAudience && !isPresenceHidden(targetUserId);
  return {
    userId: targetUserId,
    online: canSee ? online : false,
    lastActiveAt: canSee ? (getChatUserLastActiveAt(targetUserId) || new Date()).toISOString() : null,
    hidden: !canSee,
    reachable: shares && online,
  };
};

const extractHandshakeToken = (socket: Socket) => {
  const authToken = String(socket.handshake?.auth?.token || "").trim();
  if (authToken) return authToken.startsWith("Bearer ") ? authToken.slice(7).trim() : authToken;
  const headerToken = String(socket.handshake?.headers?.authorization || "").trim();
  return headerToken.startsWith("Bearer ") ? headerToken.slice(7).trim() : "";
};

/** userId đã xác thực bằng JWT trong middleware; không bao giờ đọc từ payload client. */
const resolveSocketUserId = (socket: Socket) => Number(socket.data?.userId || 0);

const isInConversationRoom = (socket: Socket, conversationId: string) =>
  socket.rooms.has(conversationId) || socket.rooms.has(`conversation:${conversationId}`);

const relayTypingEvent = (socket: Socket, payload: any, isTyping: boolean) => {
  const conversationId = String(payload?.conversationId || "").trim();
  const fromUserId = resolveSocketUserId(socket);
  if (!conversationId || !fromUserId || !isInConversationRoom(socket, conversationId)) return;
  socket.to(conversationId).emit("message:typing", {
    conversationId,
    fromUserId,
    isTyping,
  });
  socket.to(conversationId).emit(isTyping ? "typing" : "stopTyping", {
    conversationId,
    fromUserId,
  });
};

const trackCallParticipation = (userId: number, payload: any) => {
  const conversationId = String(payload?.conversationId || "").trim();
  if (!userId || !conversationId) return;
  const mode: "private" | "group" =
    payload?.mode === "group" ? "group" : "private";
  const existing = activeCallByUser.get(userId);
  const peerIds = existing?.peerIds || new Set<number>();
  const targetUserId = Number(payload?.targetUserId || 0);
  if (targetUserId) peerIds.add(targetUserId);
  activeCallByUser.set(userId, {
    conversationId,
    mode: existing?.mode || mode,
    peerIds,
  });
};

const getOrCreateCallRoom = (
  conversationId: string,
  payload: any,
  userId?: number,
) => {
  const mode: "private" | "group" =
    payload?.mode === "group" ? "group" : "private";
  const callType: "voice" | "video" =
    payload?.callType === "video" ? "video" : "voice";
  const existing = activeCallRooms.get(conversationId);
  if (existing) {
    existing.mode =
      existing.mode === "group" || mode === "group" ? "group" : "private";
    if (payload?.callType) existing.callType = callType;
    existing.updatedAt = Date.now();
    return existing;
  }
  const room: ActiveCallRoom = {
    conversationId,
    // Phòng Jitsi của phiên gọi hiện tại — tái dùng cho mọi người tới khi cuộc gọi kết thúc.
    roomId: sanitizeRoomName(`zchat-${conversationId}-${Date.now()}`),
    mode,
    callType,
    initiatorId: Number(userId || 0) || undefined,
    participants: new Map(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  activeCallRooms.set(conversationId, room);
  return room;
};

const endActiveCallRoom = (conversationId: string, payload: any) => {
  const id = String(conversationId || "").trim();
  if (!id) return;
  const room = activeCallRooms.get(id);
  if (room) {
    for (const participantId of room.participants.keys()) {
      activeCallByUser.delete(participantId);
    }
    activeCallRooms.delete(id);
  }
  emitToConversation(id, "call:ended", {
    ...(payload || {}),
    conversationId: id,
    endedAt: Date.now(),
  });
};

const serializeCallRoom = (room: ActiveCallRoom) => ({
  conversationId: room.conversationId,
  roomId: room.roomId,
  mode: room.mode,
  callType: room.callType,
  initiatorId: room.initiatorId,
  participantCount: room.participants.size,
  participantIds: [...room.participants.keys()],
  participants: [...room.participants.values()],
});

/** Vào room hội thoại sau khi kiểm tra thành viên. */
const joinConversationRoom = async (socket: Socket, conversationId: string) => {
  const userId = resolveSocketUserId(socket);
  const id = String(conversationId || "").trim();
  if (!id || !userId) return false;
  if (isInConversationRoom(socket, id)) return true;
  if (!(await isConversationMember(id, userId))) {
    socket.emit("conversation:join-denied", { conversationId: id });
    return false;
  }
  socket.join(id);
  socket.join(`conversation:${id}`);
  return true;
};

const joinActiveCallRoom = async (socket: Socket, payload: any) => {
  const userId = resolveSocketUserId(socket);
  const conversationId = String(payload?.conversationId || "").trim();
  if (!userId || !conversationId) return;
  if (!(await joinConversationRoom(socket, conversationId))) return;
  const room = getOrCreateCallRoom(conversationId, payload, userId);
  const existing = room.participants.get(userId);
  room.participants.set(userId, {
    userId,
    joinedAt: existing?.joinedAt || Date.now(),
    micMuted: Boolean(payload?.micMuted ?? existing?.micMuted ?? false),
    cameraOff: Boolean(
      payload?.cameraOff ??
      existing?.cameraOff ??
      payload?.callType !== "video",
    ),
  });
  room.updatedAt = Date.now();
  trackCallParticipation(userId, {
    ...payload,
    conversationId,
    mode: room.mode,
  });
  socket.emit("call:participants", serializeCallRoom(room));
  socket.to(conversationId).emit("call:participants", serializeCallRoom(room));
};

const leaveActiveCallRoom = (userId: number, conversationId?: string) => {
  const targetConversationId =
    conversationId || activeCallByUser.get(userId)?.conversationId;
  clearCallParticipation(userId, false);
  if (!targetConversationId) return null;
  const room = activeCallRooms.get(targetConversationId);
  if (!room) return null;
  room.participants.delete(userId);
  room.updatedAt = Date.now();
  if (room.participants.size === 0) {
    activeCallRooms.delete(targetConversationId);
    return null;
  }
  return room;
};

const clearCallParticipation = (userId: number, clearRoom = true) => {
  if (clearRoom) leaveActiveCallRoom(userId);
  activeCallByUser.delete(userId);
};

/**
 * Relay tín hiệu cuộc gọi. fromUserId luôn là user của socket.
 * - Có targetUserId: cả người gửi và người nhận phải là thành viên conversationId.
 * - Không có targetUserId: người gửi phải đang ở room hội thoại.
 */
const relayCallEvent = async (socket: Socket, eventName: string, payload: any) => {
  const conversationId = String(payload?.conversationId || "").trim();
  const targetUserId = Number(payload?.targetUserId || 0);
  const senderUserId = resolveSocketUserId(socket);
  if (!senderUserId || !conversationId) return;
  const normalizedPayload = {
    ...(payload || {}),
    conversationId,
    fromUserId: senderUserId,
  };

  if (targetUserId) {
    if (targetUserId === senderUserId) return;
    const [senderOk, targetOk] = await Promise.all([
      isConversationMember(conversationId, senderUserId),
      isConversationMember(conversationId, targetUserId),
    ]);
    if (!senderOk || !targetOk) return;
    if (
      !isChatUserOnline(targetUserId) &&
      ["call:offer", "call:incoming", "call:initiate"].includes(eventName)
    )
      return;
    socket.to(`user:${targetUserId}`).emit(eventName, normalizedPayload);
    return;
  }

  if (!isInConversationRoom(socket, conversationId)) return;
  socket
    .to(conversationId)
    .to(`conversation:${conversationId}`)
    .emit(eventName, normalizedPayload);
};

const notifyCallAnsweredOnOtherDevices = (
  socket: Socket,
  payload: any,
  answeredAt: number,
) => {
  const answeredByUserId = resolveSocketUserId(socket);
  if (!answeredByUserId) return;

  socket.to(`user:${answeredByUserId}`).emit("call:answered", {
    ...(payload || {}),
    fromUserId: answeredByUserId,
    answeredByUserId,
    answeredAt,
  });
};

const notifyCallClosedOnOtherDevices = (
  socket: Socket,
  eventName: "call:reject" | "call:ended",
  payload: any,
) => {
  const fromUserId = resolveSocketUserId(socket);
  if (!fromUserId) return;
  socket.to(`user:${fromUserId}`).emit(eventName, {
    ...(payload || {}),
    fromUserId,
  });
};

const updateParticipantMedia = (
  socket: Socket,
  conversationId: string,
  patch: { micMuted?: boolean; cameraOff?: boolean },
) => {
  const userId = resolveSocketUserId(socket);
  if (!conversationId || !userId) return null;
  const room = activeCallRooms.get(conversationId);
  const participant = room?.participants.get(userId);
  if (!room || !participant) return null;
  room.participants.set(userId, { ...participant, ...patch, userId });
  room.updatedAt = Date.now();
  return room;
};

const pickMediaPatch = (payload: any) => {
  const patch: { micMuted?: boolean; cameraOff?: boolean } = {};
  if (payload?.micMuted !== undefined) patch.micMuted = Boolean(payload.micMuted);
  if (payload?.cameraOff !== undefined) patch.cameraOff = Boolean(payload.cameraOff);
  return patch;
};

/** Bọc handler async để lỗi không làm crash process. */
const safe =
  <A extends any[]>(fn: (...args: A) => Promise<void> | void) =>
  (...args: A) => {
    Promise.resolve()
      .then(() => fn(...args))
      .catch((error) => console.error("[socket] handler error:", error));
  };

/**
 * Middleware xác thực socket: chỉ chấp nhận JWT hợp lệ (auth.token hoặc header Authorization)
 * của tài khoản còn hoạt động. userId lấy từ token, không bao giờ từ payload client.
 */
export const authenticateSocket = async (socket: Socket, next: (error?: Error) => void) => {
  const token = extractHandshakeToken(socket);
  if (!token) return next(new Error("unauthorized"));

  let userId = 0;
  try {
    const decoded = jwt.verify(token, getAccessTokenSecret(), {
      algorithms: ["HS256"],
    }) as { id?: number | string };
    userId = Number(decoded?.id || 0);
  } catch {
    return next(new Error("unauthorized"));
  }
  if (!userId) return next(new Error("unauthorized"));

  let info: SocketUserInfo | null = { userId, role: "" };
  if (socketUserResolver) {
    try {
      info = await socketUserResolver(userId);
    } catch {
      return next(new Error("unavailable"));
    }
    if (!info) return next(new Error("revoked"));
    // Tài khoản hợp lệ theo DB (ví dụ hết hạn tạm khóa) → bỏ cờ thu hồi cũ.
    revokedSocketUsers.delete(userId);
  } else if (revokedSocketUsers.has(userId)) {
    return next(new Error("revoked"));
  }

  socket.data.userId = userId;
  socket.data.role = String(info.role || "").toUpperCase();
  next();
};

export const registerChatSocketHandlers = (server: Server) => {
  server.use(authenticateSocket);

  server.on("connection", (socket) => {
    const userId = resolveSocketUserId(socket);
    if (!userId) {
      socket.disconnect(true);
      return;
    }

    socket.join(`user:${userId}`);
    if (["ADMIN", "MODERATOR"].includes(String(socket.data.role || ""))) {
      socket.join(STAFF_ROOM);
    }
    const sockets = onlineSocketsByUser.get(userId) || new Set<string>();
    sockets.add(socket.id);
    onlineSocketsByUser.set(userId, sockets);
    lastActiveByUser.set(userId, new Date());
    broadcastPresence(userId, true);

    socket.on("join-conversation", safe(async (conversationId: string) => {
      await joinConversationRoom(socket, conversationId);
    }));
    socket.on("conversation:join", safe(async (payload) => {
      await joinConversationRoom(socket, String(payload?.conversationId || payload || ""));
    }));

    const leaveRoom = (raw: unknown) => {
      const roomId = String(raw || "").trim();
      if (roomId) {
        socket.leave(roomId);
        socket.leave(`conversation:${roomId}`);
      }
    };
    socket.on("leave-conversation", (conversationId: string) => leaveRoom(conversationId));
    socket.on("conversation:leave", (payload) => leaveRoom(payload?.conversationId || payload));

    // Tin nhắn, reaction, thông báo chỉ do server phát sau khi lưu DB → không relay từ client.

    socket.on("message:typing", (payload) =>
      relayTypingEvent(socket, payload, Boolean(payload?.isTyping)),
    );
    socket.on("typing", (payload) => relayTypingEvent(socket, payload, true));
    socket.on("stopTyping", (payload) =>
      relayTypingEvent(socket, payload, false),
    );
    socket.on("presence:check", safe(async (payload, ack) => {
      if (typeof ack !== "function") return;
      ack(await resolvePresenceFor(userId, Number(payload?.userId || 0)));
    }));

    const relay = (incoming: string, outgoing = incoming) =>
      socket.on(incoming, safe(async (payload) => {
        await relayCallEvent(socket, outgoing, payload);
      }));

    relay("call:initiate", "call:incoming");
    relay("call:incoming");
    relay("call:accepted");
    relay("webrtc:offer");
    relay("webrtc:answer");
    relay("webrtc:ice-candidate");
    relay("call:offer");
    relay("call:ice-candidate");
    relay("call_ended");
    relay("participant_speaking");

    socket.on("call:accept", safe(async (payload) => {
      const answeredAt = Date.now();
      const answerPayload = { ...(payload || {}), answeredAt };
      await relayCallEvent(socket, "call:accepted", answerPayload);
      notifyCallAnsweredOnOtherDevices(socket, answerPayload, answeredAt);
    }));

    // Cấp phát phòng Jitsi cho hội thoại: tái dùng phòng của phiên đang diễn ra, nếu chưa có thì tạo mới.
    socket.on("call:room:acquire", safe(async (payload, ack) => {
      const conversationId = String(payload?.conversationId || "").trim();
      if (!conversationId || !(await isConversationMember(conversationId, userId))) {
        if (typeof ack === "function") ack({ conversationId: "", roomId: "" });
        return;
      }
      const room = getOrCreateCallRoom(conversationId, payload, userId);
      // Giữ chỗ người gọi để phòng được dọn đúng qua leave/end/disconnect (kể cả khi chưa join hẳn).
      if (!room.participants.has(userId)) {
        room.participants.set(userId, {
          userId,
          joinedAt: Date.now(),
          micMuted: false,
          cameraOff: payload?.callType !== "video",
        });
      }
      room.updatedAt = Date.now();
      trackCallParticipation(userId, {
        ...payload,
        conversationId,
        mode: room.mode,
      });
      if (typeof ack === "function")
        ack({ conversationId, roomId: room.roomId });
    }));
    socket.on("call:room:status", safe(async (payload, ack) => {
      const conversationId = String(payload?.conversationId || "").trim();
      const callSessionId = String(
        payload?.callSessionId || payload?.roomId || "",
      ).trim();
      const allowed = conversationId && (await isConversationMember(conversationId, userId));
      const room = allowed ? activeCallRooms.get(conversationId) : null;
      if (typeof ack === "function") {
        ack(
          room
            ? {
                ...serializeCallRoom(room),
                active: true,
                requestedRoomId: callSessionId,
              }
            : {
                conversationId,
                roomId: callSessionId,
                active: false,
                participantCount: 0,
                participantIds: [],
              },
        );
      }
    }));
    socket.on("call:answer", safe(async (payload) => {
      const answeredAt = Date.now();

      if (payload?.useJitsi) {
        await joinActiveCallRoom(socket, payload);
      }

      // Luôn dùng thời gian của server để tính thời lượng cuộc gọi chính xác.
      await relayCallEvent(socket, "call:answer", {
        ...(payload || {}),
        answeredAt,
      });
      notifyCallAnsweredOnOtherDevices(
        socket,
        { ...(payload || {}), answeredAt },
        answeredAt,
      );
    }));
    socket.on("call:reject", safe(async (payload) => {
      await relayCallEvent(socket, "call:reject", payload);
      notifyCallClosedOnOtherDevices(socket, "call:reject", payload);
    }));

    const joinAndRelay = (eventName: string, mode?: "private" | "group") =>
      socket.on(eventName, safe(async (payload) => {
        await joinActiveCallRoom(socket, mode ? { ...payload, mode } : payload);
        await relayCallEvent(socket, eventName, payload);
      }));
    joinAndRelay("call:join");
    joinAndRelay("call_started", "private");
    joinAndRelay("call_joined", "private");
    joinAndRelay("group_call_started", "group");
    joinAndRelay("group_call_joined", "group");

    const leaveAndRelay = (eventName: string) =>
      socket.on(eventName, safe(async (payload) => {
        const room = leaveActiveCallRoom(
          userId,
          String(payload?.conversationId || "").trim(),
        );
        if (room) {
          emitToConversation(
            room.conversationId,
            "call:participants",
            serializeCallRoom(room),
          );
        }
        await relayCallEvent(socket, eventName, payload);
        await relayCallEvent(socket, "call:left", payload);
      }));
    leaveAndRelay("call:leave");
    leaveAndRelay("group_call_left");

    socket.on("call:end", safe(async (payload) => {
      const conversationId =
        String(payload?.conversationId || "").trim() ||
        activeCallByUser.get(userId)?.conversationId ||
        "";
      const endPayload = { ...(payload || {}), conversationId, fromUserId: userId };
      if (conversationId && (await isConversationMember(conversationId, userId))) {
        endActiveCallRoom(conversationId, endPayload);
      }
      notifyCallClosedOnOtherDevices(socket, "call:ended", endPayload);
    }));
    socket.on("group_call_ended", safe(async (payload) => {
      const conversationId = String(payload?.conversationId || "").trim();
      if (conversationId && (await isConversationMember(conversationId, userId))) {
        endActiveCallRoom(conversationId, { ...(payload || {}), fromUserId: userId });
      }
      activeCallByUser.delete(userId);
      await relayCallEvent(socket, "group_call_ended", payload);
    }));

    socket.on("participant_updated", safe(async (payload) => {
      const conversationId = String(payload?.conversationId || "").trim();
      const room = updateParticipantMedia(socket, conversationId, pickMediaPatch(payload));
      if (room) socket.to(conversationId).emit("call:participants", serializeCallRoom(room));
      await relayCallEvent(socket, "participant_updated", payload);
    }));
    socket.on("participant_muted", safe(async (payload) => {
      const conversationId = String(payload?.conversationId || "").trim();
      updateParticipantMedia(socket, conversationId, { micMuted: payload?.micMuted !== false });
      await relayCallEvent(socket, "participant_muted", payload);
    }));
    socket.on("participant_camera_off", safe(async (payload) => {
      const conversationId = String(payload?.conversationId || "").trim();
      updateParticipantMedia(socket, conversationId, { cameraOff: true });
      await relayCallEvent(socket, "participant_camera_off", payload);
    }));
    socket.on("participant_camera_on", safe(async (payload) => {
      const conversationId = String(payload?.conversationId || "").trim();
      updateParticipantMedia(socket, conversationId, { cameraOff: false });
      await relayCallEvent(socket, "participant_camera_on", payload);
    }));
    socket.on("call:participants", (payload) => {
      const conversationId = String(payload?.conversationId || "").trim();
      if (!conversationId || !isInConversationRoom(socket, conversationId)) return;
      const room = activeCallRooms.get(conversationId);
      const participantIds = Array.isArray(payload?.participantIds)
        ? payload.participantIds.map((id: unknown) => Number(id)).filter((id: number) => id > 0)
        : [];
      socket.to(conversationId).emit(
        "call:participants",
        room
          ? serializeCallRoom(room)
          : {
              conversationId,
              participantCount: Number(payload?.participantCount || 0),
              participantIds,
            },
      );
    });

    socket.on("disconnect", () => {
      const sockets = onlineSocketsByUser.get(userId);
      sockets?.delete(socket.id);
      lastActiveByUser.set(userId, new Date());
      if (!sockets?.size) {
        onlineSocketsByUser.delete(userId);
        broadcastPresence(userId, false);
        void presencePersister?.(userId, new Date()).catch(() => undefined);
        // Nếu user đang trong cuộc gọi và rớt kết nối hẳn → báo cho các bên còn lại để tránh kẹt.
        const call = activeCallByUser.get(userId);
        if (call) {
          const payload = {
            conversationId: call.conversationId,
            fromUserId: userId,
            userId,
            reason: "disconnected",
          };
          if (call.mode === "group") {
            const room = leaveActiveCallRoom(userId, call.conversationId);
            emitToConversation(call.conversationId, "group_call_left", payload);
            emitToConversation(call.conversationId, "call:left", payload);
            if (room) {
              emitToConversation(
                call.conversationId,
                "call:participants",
                serializeCallRoom(room),
              );
            }
          } else {
            endActiveCallRoom(call.conversationId, payload);
          }
          clearCallParticipation(userId);
        }
      }
    });
  });
};
