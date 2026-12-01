import { GameEvents } from "../contracts.js";
import { getRoomBySocketId } from "../store/rooms.js";
import { getGame, toClientState } from "../store/game.js";
import { beginTransaction, getTransaction, clearTransaction, prepareInteraction } from "../store/transactions.js";

const error = (socket, message) => socket.emit(GameEvents.ERROR, { message });

function publishPreview(io, game, transaction) {
	const recipients = new Set([transaction.userId, transaction.draft.pendingInteraction?.forUserId]);
	for (const player of game.players) {
		if (recipients.has(player.userId)) {
			io.to(player.socketId).emit(GameEvents.STATE, toClientState(game, player.userId));
		}
	}
}

// Effects execute on a detached draft. Their broadcasts are held until the
// entire action resolves; only the chooser receives provisional state.
export function runTransaction(io, socket, payload, action, responding = false) {
	const room = getRoomBySocketId(socket.id);
	const game = room?.status === "in-progress" ? getGame(room.id) : null;
	if (!game) return error(socket, "No active game");
	let transaction = getTransaction(room.id);
	if (responding && !transaction) return action(io, socket, payload, game);
	if (!responding && (transaction || game.pendingInteraction)) {
		return error(socket, "Finish or cancel the pending action first");
	}
	if (responding) {
		const pending = transaction.draft.pendingInteraction;
		if (!pending || pending.forUserId !== socket.data.userId) return error(socket, "Not your interaction");
		if (payload?.interactionId !== pending.interactionId) return error(socket, "This choice is no longer current");
	} else {
		transaction = beginTransaction(game, socket.data.userId);
	}
	const before = structuredClone(transaction.draft);
	const wasCancellable = transaction.cancellable;
	const bufferedActions = [];
	let failure;
	const bufferedIo = {
		to: (target) => ({ emit: (event, data) => {
			if (event === GameEvents.ACTION && data.action !== "interaction") bufferedActions.push({ target, data });
		} }),
	};
	const bufferedSocket = {
		id: socket.id, data: socket.data,
		emit: (event, data) => { if (event === GameEvents.ERROR) failure = data.message; },
	};
	try {
		action(bufferedIo, bufferedSocket, payload, transaction.draft);
	} catch (err) {
		transaction.draft = before;
		transaction.cancellable = wasCancellable;
		if (!responding) clearTransaction(room.id);
		else publishPreview(io, game, transaction);
		console.error("[game] Transaction failed:", err.message);
		return error(socket, "Action failed; please try again");
	}
	if (failure) {
		transaction.draft = before;
		transaction.cancellable = wasCancellable;
		if (!responding) clearTransaction(room.id);
		else publishPreview(io, game, transaction);
		return error(socket, failure);
	}
	transaction.actions.push(...bufferedActions);
	if (transaction.draft.pendingInteraction) {
		prepareInteraction(transaction);
		publishPreview(io, game, transaction);
		return;
	}
	// Preserve object identities used by existing game handlers and observers.
	transaction.draft.players = transaction.draft.players.map((draftPlayer) => {
		const current = game.players.find((p) => p.userId === draftPlayer.userId);
		return current ? Object.assign(current, draftPlayer) : draftPlayer;
	});
	for (const key of Object.keys(game)) delete game[key];
	Object.assign(game, transaction.draft);
	clearTransaction(room.id);
	for (const player of game.players) io.to(player.socketId).emit(GameEvents.STATE, toClientState(game, player.userId));
	for (const { target, data } of transaction.actions) io.to(target).emit(GameEvents.ACTION, data);
}

export function handleCancelAction(io, socket, payload) {
	const room = getRoomBySocketId(socket.id);
	const transaction = room && getTransaction(room.id);
	const pending = transaction?.draft.pendingInteraction;
	if (!transaction || transaction.userId !== socket.data.userId || !pending?.canCancel) {
		return error(socket, "This action cannot be cancelled");
	}
	if (payload?.interactionId !== pending.interactionId) return error(socket, "This choice is no longer current");
	clearTransaction(room.id);
	const game = getGame(room.id);
	if (game) socket.emit(GameEvents.STATE, toClientState(game, socket.data.userId));
}
