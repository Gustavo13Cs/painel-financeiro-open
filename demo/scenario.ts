import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { SHEET_COLUMNS } from "@/modules/sheets/domain/sheet-plan";
import { ensureBankSources } from "@/server/bank-composition";
import { synchronizeCardObservations } from "@/server/cards-composition";
import { getMonthOverview } from "@/server/overview-composition";
import { getPaymentProjection } from "@/server/payment-projection-composition";
import { ensureSheetSources } from "@/server/sheets-composition";

const database = "postgresql://demo:demo_local_only@demo-db:5432/painel_demo";
const month = "2027-01";
const today = "2026-12-16";

// Only this isolated fixture calls the application services. No owner or other
// financial input comes from HTTP. A fresh owner also isolates repeated starts.
export async function prepareScenario() {
  if (process.env.DATABASE_DIRECT_URL !== database || process.env.DATABASE_URL !== database) {
    throw new Error("Use o banco exclusivo de compose.demo.yaml.");
  }
  execFileSync(process.execPath, ["scripts/migrate.ts"], { stdio: "inherit" });
  const client = new Client({ connectionString: database });
  await client.connect();
  try {
    const ownerId = "demo-" + randomUUID();
    const owner = { ownerId };
    const [sheet] = await ensureSheetSources(owner);
    assert(sheet);
    for (const { key, label, column, kind } of SHEET_COLUMNS) {
      const amount = key === "salario" ? 100000 : 0;
      await client.query(
        `INSERT INTO sheet_plan_cells (
          owner_id, source_id, source_year, month_start, key, label, kind,
          category_id, cell, amount_cents, base_cents, remote_cents, writable, state
        ) VALUES ($1, $2, 2027, '2027-01-01', $3, $4, $5, $3, $6, $7, $7, $7, true, 'synced')`,
        [ownerId, sheet.id, key, label, kind, String.fromCharCode(64 + column) + "2", amount],
      );
    }

    const [source] = await ensureBankSources(owner);
    assert(source);
    const accountId = randomUUID(), cardId = randomUUID(), subscriptionId = randomUUID();
    await client.query(
      `UPDATE bank_sources SET last_successful_sync_at=now(), last_completed_version=1, lease_version=1
       WHERE owner_id=$1`, [ownerId],
    );
    await client.query(
      `INSERT INTO payment_cards (owner_id, id, name, source_id, account_id)
       VALUES ($1, $2, 'Cartão pessoal', $3, $4)`, [ownerId, cardId, source.id, accountId],
    );
    await client.query(
      `INSERT INTO card_month_coverage (owner_id, month_start, card_ids, confirmed)
       VALUES ($1, '2027-01-01', $2::jsonb, true)`, [ownerId, JSON.stringify([cardId])],
    );
    await client.query(
      `INSERT INTO card_subscriptions (owner_id, id, operation_key, name, merchant_keys, creation_payload)
       VALUES ($1, $2, gen_random_uuid(), 'Clube de leitura', '["CLUBE DE LEITURA"]', '{}')`,
      [ownerId, subscriptionId],
    );
    await client.query(
      `INSERT INTO card_subscription_terms
       (owner_id, subscription_id, from_month, card_id, amount_cents, third_party_cents, active)
       VALUES ($1, $2, '2027-01-01', $3, 10000, 0, true)`, [ownerId, subscriptionId, cardId],
    );

    async function snapshot(expected: "expected" | "observed") {
      const overview = await getMonthOverview(owner, month, today);
      const projection = await getPaymentProjection(owner, month, today, overview);
      const [subscription] = overview.subscriptionOccurrences;
      assert(subscription && overview.subscriptionOccurrences.length === 1);
      assert.equal(subscription.state, expected);
      assert.equal(subscription.personalCents, 10000n);
      assert.equal(projection.incomeCents, 100000n);
      assert.equal(projection.scheduledOutflowCents, 10000n);
      assert.equal(projection.projectedSurplusCents, 90000n);
      assert.equal(projection.invoices.length, expected === "expected" ? 0 : 1);
      const [invoice] = projection.invoices;
      if (invoice) {
        assert.equal(invoice.paymentStatus, "unpaid");
        assert.equal(invoice.remainingCents, 10000n);
        assert.equal(invoice.paidCents, 0n);
      }
      return { subscription, invoice, income: projection.incomeCents,
        expense: projection.scheduledOutflowCents, surplus: projection.projectedSurplusCents };
    }

    const before = await snapshot("expected");

    // The simulated input starts where a synchronization worker would have
    // persisted observations. The app matches purchases and imports invoices.
    const billId = randomUUID();
    await client.query(
      `INSERT INTO bank_statement_observations (
         owner_id, source_id, account_id, bill_id, account_label, total_cents, reported_total,
         rounded_to_cents, currency, due_date, closing_date, payments, observed_at, observed_version
       ) VALUES ($1, $2, $3, $4, 'Cartão pessoal', 10000, '100.00', false, 'BRL',
                 '2027-01-05', '2026-12-15', '[]', now(), 1)`,
      [ownerId, source.id, accountId, billId],
    );
    await client.query(
      `INSERT INTO bank_purchase_observations (
         owner_id, source_id, account_id, transaction_id, description, amount_cents, reported_amount,
         rounded_to_cents, currency, status, kind, purchase_date, transaction_date, bill_id,
         observed_at, observed_version
       ) VALUES ($1, $2, $3, gen_random_uuid(), 'Clube de leitura', 10000, '100.00',
                 false, 'BRL', 'POSTED', 'purchase', '2026-12-14', '2026-12-14', $4, now(), 1)`,
      [ownerId, source.id, accountId, billId],
    );
    await synchronizeCardObservations(owner);
    // Simulate the owner's check that the entire invoice is still outstanding.
    await client.query(
      `INSERT INTO card_invoice_checks (owner_id, invoice_id, amount_cents, due_date, checked_on)
       SELECT owner_id, id, api_total_cents, due_date, $3 FROM card_invoices
       WHERE owner_id=$1 AND api_bill_id=$2`, [ownerId, billId, today],
    );
    const after = await snapshot("observed");
    return { before, after };
  } finally {
    await client.end();
  }
}
