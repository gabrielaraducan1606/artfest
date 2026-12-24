import test from "node:test";
import assert from "node:assert/strict";
import { dependencyLines, marketplaceRowAction, marketplaceRowState, optOutConfirmation, percent } from "./salesChannelsView.js";

test("procentele se afișează din puncte de bază", () => {
  assert.equal(percent(500), "5%");
  assert.equal(percent(0), "0%");
  assert.equal(percent(250), "2.5%");
  assert.equal(percent(null), null);
});

test("starea și acțiunea fiecărui magazin urmează răspunsul serverului", () => {
  const base = { eligible: true, optedOut: false, inMarketplace: true, canOptOut: true, canOptIn: false, reason: null };
  assert.equal(marketplaceRowState(base).tone, "on");
  assert.equal(marketplaceRowAction(base).kind, "opt_out");

  const out = { ...base, optedOut: true, inMarketplace: false, canOptOut: false, canOptIn: true };
  assert.equal(marketplaceRowState(out).tone, "off");
  assert.equal(marketplaceRowAction(out).kind, "opt_in");

  const basic = { ...base, canOptOut: false, reason: "plan_required" };
  assert.equal(marketplaceRowAction(basic).kind, "none");
  assert.match(marketplaceRowAction(basic).note, /Pro sau Business/);

  const independent = { ...base, eligible: false, inMarketplace: false, canOptOut: false, marketplaceStatus: "INDEPENDENT_ONLY", reason: "not_eligible" };
  assert.equal(marketplaceRowState(independent).tone, "muted");
  assert.match(marketplaceRowAction(independent).note, /echipa Artfest/);
  assert.match(marketplaceRowState({ ...independent, marketplaceStatus: "PENDING_REVIEW" }).label, /evaluare/);
});

test("confirmarea spune clar efectul, fără să promită schimbări la comenzile plasate", () => {
  const c = optOutConfirmation({ name: "Atelier A" }, { ownStoreBps: 0 });
  assert.match(c.title, /Atelier A/);
  assert.ok(c.points.some((p) => /comision 0%/.test(p)));
  assert.ok(c.points.some((p) => /deja plasate/.test(p)));
  assert.deepEqual(
    dependencyLines([
      { type: "vendor_campaign", label: "Reduceri de iarnă", endsAt: "2026-12-31T12:00:00Z" },
      { type: "creator_collaboration", label: "Colaborare cu Ana", endsAt: null },
    ]),
    ["Campanie: Reduceri de iarnă (până la 31.12.2026)", "Colaborare Artfest Creators: Colaborare cu Ana"]
  );
});

test("la revenirea pe Basic alegerea se cere doar pentru magazinele retrase și eligibile", async () => {
  const { storesAwaitingBasicChoice } = await import("./salesChannelsView.js");
  const channels = {
    supported: true,
    stores: [
      { id: "a", optedOut: true, canOptIn: true },
      { id: "b", optedOut: false, canOptIn: false },
      { id: "c", optedOut: true, canOptIn: false }, // retras, dar neeligibil: nu poate reveni
    ],
  };
  assert.deepEqual(storesAwaitingBasicChoice(channels).map((s) => s.id), ["a"]);
  assert.deepEqual(storesAwaitingBasicChoice({ supported: false, stores: channels.stores }), []);
});

test("Basic: rândul domeniului propriu nu arată procentul tehnic, ci „Disponibil cu Pro sau Business”", async () => {
  const { ownStoreChannelLabel } = await import("./salesChannelsView.js");
  assert.deepEqual(ownStoreChannelLabel("5%", false), { title: "Magazin pe domeniul propriu", detail: "Disponibil cu Pro sau Business" });
  assert.equal(ownStoreChannelLabel("0%", true).title, "Magazin pe domeniul propriu · comision 0%");
});
