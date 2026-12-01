import jwt from "jsonwebtoken";
import { handleCancelAction } from "./handlers/transactions.js";

import {
	handleRoomCreate,
	handleRoomJoin,
	handleRoomLeave,
	handleRoomReady,
	handleRoomUpdate,
	removeRoomMember,
} from "./handlers/room.js";
import { handleLobbyRooms } from "./handlers/lobby.js";
import {
	getRoomBySocketId,
	getRoomByUserId,
	updatePlayerSocketId,
	setPlayerConnected,
	toRoomDetail,
} from "./store/rooms.js";
import { scheduleDisconnect, cancelDisconnect } from "./store/sessions.js";
import { LobbyEvents, RoomEvents, GameEvents } from "./contracts.js";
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
		socket.on(RoomEvents.READY, () => {
			handleRoomReady(io, socket);
		});

		// Game events
		socket.on(GameEvents.START, () => handleGameStart(io, socket));
		socket.on(GameEvents.HUNT_PICK, (payload) =>
			handleHuntPick(io, socket, payload),
		);
		socket.on(GameEvents.SELL, (payload) => handleSell(io, socket, payload));
		socket.on(GameEvents.TAME, (payload) => handleTame(io, socket, payload));
		socket.on(GameEvents.SUMMON, (payload) =>
			handleSummon(io, socket, payload),
		);
		socket.on(GameEvents.REMOVE, (payload) =>
			handleRemove(io, socket, payload),
		);
		socket.on(GameEvents.ACTIVATE, (payload) =>
			handleActivate(io, socket, payload),
		);
		socket.on(GameEvents.RESPOND, (payload) =>
			handleRespond(io, socket, payload),
		);
		socket.on(GameEvents.CANCEL, (payload) => handleCancelAction(io, socket, payload));
		socket.on(GameEvents.END_TURN, () => handleEndTurn(io, socket));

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

		socket.on(GameEvents.REQUEST_STATE, (payload) => {
			const roomId = payload?.roomId;
			const room = restoreRoom(io, socket, roomId, false);
			if (!room) {
				socket.emit(GameEvents.ENDED, { reason: "session_expired", username, roomId });
				return;
			}

			socket.emit(RoomEvents.JOINED, { roomDetail: toRoomDetail(room) });
			const game = getGame(room.id);
			if (game) {
				socket.emit(GameEvents.STATE, toClientState(game, userId));
			}
		});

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
			io.to(roomId).emit(RoomEvents.PLAYER_RECONNECTING, { userId, username });

			console.log(
				`[socket] Grace period started for userId: ${userId} in room: ${roomId}`,
			);

			scheduleDisconnect(userId, roomId, socketId, () => {
				const currentRoom = getRoomBySocketId(socketId);
				const player = currentRoom?.players.find((p) => p.userId === userId);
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

	const player = room.players.find((p) => p.userId === userId);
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
