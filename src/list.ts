import { renderTicketCard, type TicketCardOptions } from "./cards";
import { issueKey, type MapTree } from "./model";
import { groupTicketsByActionability } from "./view-state";

/** Compact mode: full-width rows grouped by actionability. */
export function renderList(
  section: HTMLElement,
  map: MapTree,
  cardOptions: Omit<TicketCardOptions, "asRow">,
): void {
  const groups = groupTicketsByActionability(map.tickets);
  const list = section.createDiv({ cls: "wf-list" });
  for (const group of groups) {
    if (group.tickets.length === 0) continue;
    const heading = list.createDiv({ cls: "wf-group-h" });
    heading.createSpan({ text: group.label });
    heading.createSpan({ cls: "wf-group-count", text: String(group.tickets.length) });
    for (const ticket of group.tickets) {
      const card = renderTicketCard(list, ticket, map, { ...cardOptions, asRow: true });
      // Scroll anchor for re-renders; includes the group so a card that moved
      // (takeable → claimed) isn't used as the anchor.
      card.dataset.anchor = `${group.label}:${issueKey(ticket.repo, ticket.issue.number)}`;
    }
  }
}
