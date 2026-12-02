import { GameEvents } from "./contracts.js";
import { getRoomBySocketId, getRoomByUserId } from "./store/rooms.js";
import { getGame } from "./store/game.js";
import { getTransaction } from "./store/transactions.js";

// Run at the socket boundary, after all effects, previews and phase changes.
// These are server-only snapshots, including hidden hands and effect context.
export function withGameEventLogging(event, socket, handler) {
	return (...args) => {
		const roomBefore = getRoomBySocketId(socket.id);
		const gameBefore = roomBefore && getGame(roomBefore.id);
		const errors = [];
		const observedSocket = Object.create(socket);
		observedSocket.emit = (name, data, ...rest) => {
			if (name === GameEvents.ERROR) errors.push(data);
			return socket.emit(name, data, ...rest);
		};
		let exception;
		try {
			return handler(observedSocket, ...args);
		} catch (err) {
			exception = err;
			throw err;
		} finally {
			const room = getRoomBySocketId(socket.id) ?? roomBefore
				?? getRoomByUserId(socket.data.userId);
			const roomId = room?.id ?? null;
			const game = (roomId && getGame(roomId)) ?? gameBefore ?? null;
			const transaction = roomId && getTransaction(roomId);
			console.log(JSON.stringify({
				type: "game:event",
				timestamp: new Date().toISOString(),
				roomId,
				event,
				actor: { userId: socket.data.userId, username: socket.data.username, socketId: socket.id },
				payload: args[0] ?? null,
				outcome: exception ? "failed" : errors.length ? "rejected" : "processed",
				errors,
				...(exception && { exception: exception.message }),
				gameState: game,
				pendingTransaction: transaction ? {
					userId: transaction.userId,
					cancellable: transaction.cancellable,
					gameState: transaction.draft,
					actions: transaction.actions,
				} : null,
			}));
		}
	};
}
