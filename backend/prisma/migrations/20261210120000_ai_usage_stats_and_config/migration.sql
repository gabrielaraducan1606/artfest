-- Monitorizarea persistentă și configurarea AI din Admin (docs/credite-ai-analiza.md §11).
-- Doar tabele NOI: nu atinge AiUsageDaily (cotele colecțiilor) și nici alte tabele.
-- Fără FK: statisticile rămân și dacă un cont e șters (subjectId = id-ul intern, fără alte date personale).

-- Agregate zilnice (zi București) ale apelurilor AI și ale evenimentelor de protecție.
-- subjectId = '' -> rândul agregat; altfel id-ul utilizatorului.
-- Scriere: INSERT ... ON CONFLICT DO UPDATE (incrementare atomică), în bloc, la ~15 s.
CREATE TABLE "AiUsageStat" (
    "day" VARCHAR(10) NOT NULL,
    "feature" VARCHAR(48) NOT NULL,
    "category" VARCHAR(24) NOT NULL,
    "aiModel" VARCHAR(48) NOT NULL DEFAULT '',
    "role" VARCHAR(16) NOT NULL DEFAULT '',
    "subjectId" VARCHAR(64) NOT NULL DEFAULT '',
    "requests" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "billableFailures" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" BIGINT NOT NULL DEFAULT 0,
    "outputTokens" BIGINT NOT NULL DEFAULT 0,
    "costMicroUsd" BIGINT NOT NULL DEFAULT 0,
    "shadowCredits" INTEGER NOT NULL DEFAULT 0,
    "durationMs" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiUsageStat_pkey" PRIMARY KEY ("day", "feature", "aiModel", "role", "subjectId")
);

CREATE INDEX "AiUsageStat_subjectId_day_idx" ON "AiUsageStat"("subjectId", "day");

-- Configurarea AI din Admin: append-only, ultima revizie e cea activă (conține doar valorile schimbate).
CREATE TABLE "AiConfigRevision" (
    "id" SERIAL NOT NULL,
    "config" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" VARCHAR(64),
    "note" VARCHAR(200),

    CONSTRAINT "AiConfigRevision_pkey" PRIMARY KEY ("id")
);
