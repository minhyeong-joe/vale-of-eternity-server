import { randomUUID } from "node:crypto";

const transactions = new Map();
export const getTransaction = (roomId) => transactions.get(roomId);
export const clearTransaction = (roomId) => transactions.delete(roomId);

export function beginTransaction(game, userId) {
	const transaction = {
		userId, draft: structuredClone(game), actions: [], cancellable: true,
	};
	transactions.set(game.roomId, transaction);
	return transaction;
}

export function prepareInteraction(transaction) {
	const pending = transaction.draft.pendingInteraction;
	if (!pending) return;
	// Once hidden information or another player's choice is involved, rollback
	// must not let the initiator use that information to reconsider the action.
	if (pending.context?.source === "discardPile" || pending.forUserId !== transaction.userId) {
		transaction.cancellable = false;
	}
	pending.interactionId = randomUUID();
	pending.canCancel = transaction.cancellable && pending.forUserId === transaction.userId;
}

export function markHiddenInformationRevealed(game) {
	const transaction = transactions.get(game.roomId);
	if (transaction?.draft === game) transaction.cancellable = false;
}

export function transactionView(game, userId) {
	const transaction = transactions.get(game.roomId);
	if (!transaction || game === transaction.draft) return game;
	if (transaction.userId === userId) return transaction.draft;
	if (transaction.draft.pendingInteraction?.forUserId === userId) {
		return { ...game, pendingInteraction: transaction.draft.pendingInteraction };
	}
	return game;
}
