import { spectatorState } from "./broadcast.js";
import { withGameEventLogging } from "./logging.js";
import jwt from "jsonwebtoken";
import { handleCancelAction } from "./handlers/transactions.js";

import {
	handleRoomCreate,
	handleRoomJoin,
	handleRoomLeave,
	handleRoomReady,
	handleRoomRole,
	handleRoomUpdate,
	removeRoomMember,
} from "./handlers/room.js";
import { handleLobbyRooms } from "./handlers/lobby.js";
import { handleChatHistory, handleChatSend } from "./handlers/chat.js";
import {
	getRoomBySocketId,
	getRoomByUserId,
	updatePlayerSocketId,
	setPlayerConnected,
	toRoomDetail,
	roomMembers,
} from "./store/rooms.js";
import { scheduleDisconnect, cancelDisconnect } from "./store/sessions.js";
import { ChatEvents, LobbyEvents, RoomEvents, GameEvents } from "./contracts.js";
import {
	handleGameStart,
	handleHuntPick,
	handleSell,
	handleTame,
	handleSummon,
	handleRemove,
	handleActivate,
	handleRespond,
	handleEndTurn,
} from "./handlers/game.js";
import {
	getGame,
	toClientState,
	updateGamePlayerSocketId,
} from "./store/game.js";

export function registerSocketHandlers(io) {
	// check token for username and userId
	io.use((socket, next) => {
		const { token } = socket.handshake.auth;
		if (!token?.trim()) {
			return next(new Error("UNAUTHORIZED"));
		}
		try {
			const { userId, username } = jwt.verify(token, process.env.JWT_SECRET);
			if (!userId?.trim() || !username?.trim()) {
				return next(new Error("UNAUTHORIZED"));
			}
			socket.data.userId = userId.trim();
			socket.data.username = username.trim();
			next();
		} catch {
			return next(new Error("UNAUTHORIZED"));
		}
	});
	io.on("connection", (socket) => {
		const { userId, username } = socket.data;
		console.log(
			`[socket] connected: ${socket.id} userId: ${userId} username: ${username}`,
		);
		socket.onAny((event, ...args) => {
			if (event.startsWith("game:") || event.startsWith("chat:")) return;
			console.log(
				"EVENT:",
				event,
				args,
				`(username: ${username} userId: ${userId})`,
			);
		});
		socket.join("lobby");

		socket.on(LobbyEvents.GET_ROOMS, () => handleLobbyRooms(io, socket));
		socket.on(RoomEvents.CREATE, (payload, acknowledge) =>
			handleRoomCreate(io, socket, payload, acknowledge),
		);
		socket.on(RoomEvents.JOIN, (payload, acknowledge) =>
			handleRoomJoin(io, socket, payload, acknowledge),
		);
		socket.on(RoomEvents.LEAVE, (payload, acknowledge) =>
			handleRoomLeave(io, socket, payload, acknowledge),
		);
		socket.on(RoomEvents.UPDATE, (payload) =>
			handleRoomUpdate(io, socket, payload),
		);
		socket.on(RoomEvents.SET_ROLE, (payload) => handleRoomRole(io, socket, payload));
		socket.on(RoomEvents.READY, () => {
			handleRoomReady(io, socket);
		});
		socket.on(ChatEvents.HISTORY, (payload, acknowledge) => {
			if (typeof acknowledge !== "function") return;
			const room = typeof payload?.roomId === "string"
				? restoreRoom(io, socket, payload.roomId, false)
				: null;
			handleChatHistory(room, socket, acknowledge);
		});
		socket.on(ChatEvents.SEND, (payload, acknowledge) => handleChatSend(io, socket, payload, acknowledge));

		// All game requests are logged after their synchronous handlers finish.
		const onGame = (event, handler, spectatorAllowed = false) => socket.on(event,
			withGameEventLogging(event, socket, (requestSocket, payload) => {
				const room = getRoomBySocketId(socket.id);
				if (!spectatorAllowed && room?.spectators.some((member) => member.socketId === socket.id)) {
					return requestSocket.emit(GameEvents.ERROR, { message: "Spectators cannot take game actions." });
				}
				return handler(io, requestSocket, payload);
			}));
		onGame(GameEvents.START, handleGameStart, true);
		onGame(GameEvents.HUNT_PICK, handleHuntPick);
		onGame(GameEvents.SELL, handleSell);
		onGame(GameEvents.TAME, handleTame);
		onGame(GameEvents.SUMMON, handleSummon);
		onGame(GameEvents.REMOVE, handleRemove);
		onGame(GameEvents.ACTIVATE, handleActivate);
		onGame(GameEvents.RESPOND, handleRespond);
		onGame(GameEvents.CANCEL, handleCancelAction);
		onGame(GameEvents.END_TURN, handleEndTurn);

		socket.on(RoomEvents.RESUME, (payload, acknowledge) => {
			if (typeof acknowledge !== "function") return;
			const room = typeof payload?.roomId === "string"
				? restoreRoom(io, socket, payload.roomId, true)
				: null;
			if (!room) {
				return acknowledge({
					ok: false,
					code: "NOT_IN_ROOM",
					message: "Your place in this room is no longer available",
				});
			}
			acknowledge({ ok: true, roomDetail: toRoomDetail(room) });
		});

		socket.on(GameEvents.VIEW_PLAYER, (payload) => {
			const room = getRoomBySocketId(socket.id);
			if (!room || room.id !== payload?.roomId) return;
			const member = room.spectators.find((spectator) => spectator.socketId === socket.id);
			const game = getGame(room.id);
			if (!member || !game?.players.some((player) => player.userId === payload.playerId)) return;
			member.viewedPlayerId = payload.playerId;
			socket.emit(GameEvents.STATE, spectatorState(game, member));
		});

		onGame(GameEvents.REQUEST_STATE, (io, socket, payload) => {
			const roomId = payload?.roomId;
			const room = restoreRoom(io, socket, roomId, false);
			if (!room) {
				socket.emit(GameEvents.ENDED, { reason: "session_expired", username, roomId });
				return;
			}

			socket.emit(RoomEvents.JOINED, { roomDetail: toRoomDetail(room) });
			const game = getGame(room.id);
			if (game) {
				const member = room.spectators.find((spectator) => spectator.socketId === socket.id);
				socket.emit(GameEvents.STATE, member ? spectatorState(game, member) : toClientState(game, userId));
			}
		}, true);

		socket.on("disconnect", (reason) => {
			console.log(
				`[socket] disconnected: ${socket.id} userId: ${userId} username: ${username} — reason: ${reason}`,
			);

			const room = getRoomBySocketId(socket.id);
			// Player was only in the lobby — no grace period needed
			if (!room) return;

			const roomId = room.id;
			const socketId = socket.id; // captured for the timer closure

			// Mark the player as temporarily disconnected in the store
			setPlayerConnected(roomId, userId, false);

			// Tell the remaining room members so they can show a UI indicator
			if (room.players.some((player) => player.socketId === socketId)) {
				io.to(roomId).emit(RoomEvents.PLAYER_RECONNECTING, { userId, username });
			}

			console.log(
				`[socket] Grace period started for userId: ${userId} in room: ${roomId}`,
			);

			scheduleDisconnect(userId, roomId, socketId, () => {
				const currentRoom = getRoomBySocketId(socketId);
				const player = currentRoom && roomMembers(currentRoom).find((p) => p.userId === userId);
				if (currentRoom?.id !== roomId || !player || player.isConnected) return;
				removeRoomMember(io, roomId, socketId, userId, username);
			});
		});
	});
}

function restoreRoom(io, socket, roomId, allowTakeover) {
	const { userId } = socket.data;
	const room = getRoomByUserId(userId);
	if (!room || (roomId !== undefined && room.id !== roomId)) return null;

	const player = roomMembers(room).find((p) => p.userId === userId);
	if (player.socketId !== socket.id) {
		if (player.isConnected && !allowTakeover) return null;
		const previousSocketId = player.socketId;
		const previousSocket = io.sockets.sockets.get(previousSocketId);

		updatePlayerSocketId(room.id, userId, socket.id);
		updateGamePlayerSocketId(room.id, userId, socket.id);
		cancelDisconnect(userId, room.id, previousSocketId);

		if (previousSocket) {
			previousSocket.leave(room.id);
			previousSocket.join("lobby");
			previousSocket.emit(RoomEvents.REPLACED, { roomId: room.id });
		}
		socket.to(room.id).emit(RoomEvents.UPDATED, { roomDetail: toRoomDetail(room) });
	}
	socket.leave("lobby");
	socket.join(room.id);
	return room;
}
