import { GameEvents } from "./contracts.js";
import { toClientState } from "./store/game.js";
import { getRoom } from "./store/rooms.js";

export function spectatorState(game, member) {
	const selected = game.players.find((player) => player.userId === member.viewedPlayerId)
		?? game.players[game.firstPlayerIndex];
	member.viewedPlayerId = selected?.userId;
	// Serialize the committed game with one visible hand and no private choice state.
	return toClientState(game, selected?.userId, { spectator: true });
}

export function broadcastGameState(io, game) {
	for (const player of game.players) {
		io.to(player.socketId).emit(GameEvents.STATE, toClientState(game, player.userId));
	}
	for (const spectator of getRoom(game.roomId)?.spectators ?? []) {
		io.to(spectator.socketId).emit(GameEvents.STATE, spectatorState(game, spectator));
	}
}
