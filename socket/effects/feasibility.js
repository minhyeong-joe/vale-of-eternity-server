import { CardEffectRepo } from "./repo.js";
import { CardData } from "./cardData.js";

// Evaluate against the state in which the instant will actually run, without
// moving real cards or spending stones. Also used by free summons and Scorch.
export function summonInstantFeasible(gs, player, cardId, visiting = new Set()) {
	const after = {
		...player,
		hand: player.hand.filter((id) => id !== cardId),
		area: [...player.area, cardId],
	};
	return isInstantFeasible(gs, after, cardId, visiting);
}

export function freeSummonDiscardOptions(gs, player, visiting = new Set()) {
	return player.hand.filter((discardId) => {
		const after = { ...player, hand: player.hand.filter((id) => id !== discardId) };
		return after.hand.some((id) => summonInstantFeasible(gs, after, id, visiting));
	});
}

export function isInstantFeasible(gs, player, cardId, visiting = new Set()) {
	const instant = CardEffectRepo[cardId]?.effects.find((e) => e.type === "instant");
	if (!instant) return true;
	// Copying an effect can be valid again after a free summon consumes cards.
	// Only reject a cycle that returns to the same hand and area.
	const key = `${cardId}:${player.hand.join(",")}:${player.area.join(",")}`;
	if (visiting.has(key)) return false;
	const path = new Set(visiting).add(key);
	return instant.steps.every((step) => {
		switch (step.action) {
			case "playerDiscardCard":
				return gs.players.some((p) =>
					(p.userId === player.userId ? player : p).area.some((id) =>
						!step.filter?.family || CardData[id]?.family === step.filter.family));
			case "discardFromHand":
				return player.hand.length > 0;
			case "recoverEarnCost":
				return player.area.some((id) => id !== cardId);
			case "conditional":
				if (step.condition.check === "allCostsPresentInArea") {
					const costs = new Set(player.area.map((id) => CardData[id]?.cost));
					return step.condition.costs.every((cost) => costs.has(cost));
				}
				return true;
			case "discardSelfSummonFree":
				if (cardId === 63) {
					const after = { ...player, area: player.area.filter((id) => id !== cardId) };
					return after.hand.some((id) => CardData[id]?.family === "dragon" &&
						summonInstantFeasible(gs, after, id, path));
				}
				return freeSummonDiscardOptions(gs, player, path).length > 0;
			case "custom":
				if (step.handler === "scorch") {
					return player.area.some((id) => id !== cardId &&
						CardEffectRepo[id]?.effects.some((e) => e.type === "instant") &&
						isInstantFeasible(gs, player, id, path));
				}
				return true;
			default:
				// Optional discards and per-card rewards can resolve with zero cards.
				return true;
		}
	});
}

export function checkSummonFeasibility(gs, player, cardId) {
	return summonInstantFeasible(gs, player, cardId)
		? { ok: true }
		: { ok: false, error: `Cannot summon ${CardData[cardId]?.name ?? "card"}: instant effect requirements are not met` };
}
