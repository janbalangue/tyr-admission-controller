import { describe, expect, it } from "vitest";
import type { LLMRequest } from "async-bulkhead-llm";
import {
  createPools,
  MAX_RETAINED_ADMISSION_PROVENANCE_EVENTS,
  type AdmissionProvenance,
} from "../src/pools.js";

const request = (content = "hello"): LLMRequest => ({
  model: "gpt-4o",
  messages: [{ role: "user", content }],
  max_tokens: 0,
});

describe("async-bulkhead-llm v3.11 pool runtime", () => {
  it("reuses the immutable estimate for detailed preview and admission", async () => {
    const pools = createPools([
      {
        name: "exact",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        budget: 10_000,
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.select("gpt-4o")!;
    const prepared = pool.prepare(request("a".repeat(400)), "normal");

    expect(prepared.reservation).not.toBeNull();
    expect(prepared.reservation?.reserved).toBe(
      prepared.reservation!.input + prepared.reservation!.maxOutput,
    );
    expect(prepared.advisory.admit).toBe(true);
    expect(prepared.advisory.detail?.tokenBudget?.requested).toBe(
      prepared.reservation?.reserved,
    );

    let callbackReservation: number | undefined;
    await pool.run(
      request("a".repeat(400)),
      prepared,
      async (_signal, context) => {
        callbackReservation = context?.reservation?.reserved;
        return { usage: { input: 10, output: 0 } };
      },
      {
        priority: "normal",
        getUsage: (result) => result.usage,
      },
    );

    expect(callbackReservation).toBe(prepared.reservation?.reserved);
    expect(pool.stats().tyr.advisory).toMatchObject({
      checked: 1,
      wouldAdmit: 1,
      wouldReject: 0,
    });
  });

  it("executes shadow traffic while preserving the simulated rejection", async () => {
    const pools = createPools([
      {
        name: "shadow",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        budget: 0,
        admissionMode: "observe",
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.select("gpt-4o")!;
    const llmRequest = request();
    const prepared = pool.prepare(llmRequest, "normal");

    expect(prepared.advisory).toMatchObject({
      admit: false,
      reason: "budget_limit",
    });

    const value = await pool.run(
      llmRequest,
      prepared,
      async (_signal, context) => {
        expect(context?.admissionId).toMatch(/^shadow-/);
        context?.reportUsage({ input: 3, output: 2 });
        return "proxied";
      },
      { priority: "normal" },
    );

    expect(value).toBe("proxied");
    const stats = pool.stats();
    expect(stats.llm.admitted).toBe(0);
    expect(stats.tyr.observe).toMatchObject({
      bypassed: 1,
      usageReported: 1,
      totalInputTokens: 3,
      totalOutputTokens: 2,
    });
    expect(stats.tyr.advisory.rejectedByReason.budget_limit).toBe(1);
  });

  it("learns a per-model correction from release usage", async () => {
    const pools = createPools([
      {
        name: "adaptive",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 2,
        budget: 100_000,
        adaptiveEstimation: {
          enabled: true,
          minSamples: 1,
          smoothing: 1,
          minCorrection: 0.25,
          maxCorrection: 4,
        },
      },
    ]);
    const pool = pools.select("gpt-4o")!;
    const llmRequest = request("x".repeat(800));
    const before = pool.prepare(llmRequest, "normal");
    const baseInput = before.reservation!.input;

    await pool.run(
      llmRequest,
      before,
      async () => ({ usage: { input: baseInput * 2, output: 0 } }),
      {
        priority: "normal",
        getUsage: (result) => result.usage,
      },
    );

    const after = pool.prepare(llmRequest, "normal");
    expect(after.reservation?.input).toBe(baseInput * 2);
    expect(pool.stats().tyr.adaptiveEstimation.corrections).toEqual([
      {
        model: "gpt-4o",
        samples: 1,
        factor: 2,
        applied: 2,
      },
    ]);
  });

  it("returns outstanding work when bounded drain expires", async () => {
    const pools = createPools([
      {
        name: "drain",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
      },
    ]);
    const pool = pools.select("gpt-4o")!;
    const llmRequest = request();
    const prepared = pool.prepare(llmRequest, "normal");

    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = pool.run(
      llmRequest,
      prepared,
      async () => {
        await blocked;
        return undefined;
      },
      { priority: "normal" },
    );

    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await pools.drain(10);
    expect(result).toMatchObject({ drained: false, inFlight: 1, pending: 0 });
    expect(result.pools.drain).toMatchObject({
      drained: false,
      inFlight: 1,
      pending: 0,
    });

    release();
    await running;
  });

  it("never shadows shutdown rejections", async () => {
    const pools = createPools([
      {
        name: "closed",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        admissionMode: "observe",
      },
    ]);
    const pool = pools.select("gpt-4o")!;
    pools.close();
    const llmRequest = request();
    const prepared = pool.prepare(llmRequest, "normal");

    await expect(
      pool.run(llmRequest, prepared, async () => "must not run", {
        priority: "normal",
      }),
    ).rejects.toMatchObject({ reason: "shutdown" });
  });
  it("rejects enabled adaptive estimation without a token budget", () => {
    expect(() =>
      createPools([
        {
          name: "invalid-adaptive",
          modelPrefixes: ["gpt"],
          model: "gpt-4o",
          maxConcurrent: 1,
          adaptiveEstimation: { enabled: true },
        },
      ]),
    ).toThrow(/adaptiveEstimation requires.*budget/);
  });

});

describe("v3.11 versioned pool limits", () => {
  it("seeds and exposes complete versioned snapshots", () => {
    const pools = createPools([
      {
        name: "versioned",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 3,
        maxQueue: 2,
        initialRevision: 41,
        budget: 20_000,
        highPriorityReserve: 4_000,
        adaptiveEstimation: { enabled: false },
      },
    ]);

    expect(pools.limits()).toEqual({
      versioned: {
        revision: 41,
        maxConcurrent: 3,
        maxQueue: 2,
        tokenBudget: { budget: 20_000, highPriorityReserve: 4_000 },
      },
    });
    expect(pools.get("versioned")?.controller.limits()).toEqual(
      pools.limits().versioned,
    );
  });

  it("applies a complete higher-revision update and supports a kill switch", async () => {
    const pools = createPools([
      {
        name: "controlled",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 2,
        initialRevision: 5,
        budget: 20_000,
        adaptiveEstimation: { enabled: false },
      },
    ]);

    const result = pools.applyLimits([
      {
        pool: "controlled",
        limits: {
          revision: 6,
          maxConcurrent: 0,
          maxQueue: 10,
          tokenBudget: { budget: 0, highPriorityReserve: 0 },
        },
      },
    ]);

    expect(result).toMatchObject({ applied: true });
    expect(pools.limits().controlled).toEqual({
      revision: 6,
      maxConcurrent: 0,
      maxQueue: 10,
      tokenBudget: { budget: 0, highPriorityReserve: 0 },
    });

    const pool = pools.get("controlled")!;
    const llmRequest = request();
    const prepared = pool.prepare(llmRequest, "normal");
    expect(prepared.limits.revision).toBe(6);
    expect(prepared.advisory).toMatchObject({
      admit: false,
      reason: "budget_limit",
    });
    await expect(
      pool.run(llmRequest, prepared, async () => "must not run", {
        priority: "normal",
      }),
    ).rejects.toMatchObject({ reason: "budget_limit" });
  });

  it("preflights a multi-pool update so stale input cannot partially mutate", () => {
    const pools = createPools([
      {
        name: "a",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        initialRevision: 10,
      },
      {
        name: "b",
        modelPrefixes: ["claude"],
        model: "claude-sonnet-4",
        maxConcurrent: 2,
        initialRevision: 20,
      },
    ]);

    const before = pools.limits();
    const result = pools.applyLimits([
      {
        pool: "a",
        limits: { revision: 11, maxConcurrent: 4, maxQueue: 0 },
      },
      {
        pool: "b",
        limits: { revision: 20, maxConcurrent: 8, maxQueue: 0 },
      },
    ]);

    expect(result).toMatchObject({
      applied: false,
      reason: "stale_revision",
      pool: "b",
    });
    expect(pools.limits()).toEqual(before);
  });

  it("snapshots external limit objects once before applying them", () => {
    const pools = createPools([
      {
        name: "accessors",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        initialRevision: 3,
      },
    ]);
    const reads = { revision: 0, maxConcurrent: 0, maxQueue: 0 };
    const limits = {
      get revision() {
        reads.revision += 1;
        return reads.revision === 1 ? 4 : 0;
      },
      get maxConcurrent() {
        reads.maxConcurrent += 1;
        return reads.maxConcurrent === 1 ? 2 : 99;
      },
      get maxQueue() {
        reads.maxQueue += 1;
        return reads.maxQueue === 1 ? 1 : 99;
      },
    };

    expect(pools.applyLimits([{ pool: "accessors", limits }])).toMatchObject({
      applied: true,
    });
    expect(reads).toEqual({ revision: 1, maxConcurrent: 1, maxQueue: 1 });
    expect(pools.limits().accessors).toEqual({
      revision: 4,
      maxConcurrent: 2,
      maxQueue: 1,
    });
  });

  it("starts accepted waiters immediately when a new revision raises concurrency", async () => {
    const pools = createPools([
      {
        name: "scale-up",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        maxQueue: 1,
        initialRevision: 1,
      },
    ]);
    const pool = pools.get("scale-up")!;
    const firstRequest = request("first");
    const secondRequest = request("second");

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let secondStarted!: () => void;
    const secondDidStart = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let releaseSecond!: () => void;
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const first = pool.run(
      firstRequest,
      pool.prepare(firstRequest, "normal"),
      async () => {
        await firstBlocked;
      },
      { priority: "normal" },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));

    const second = pool.run(
      secondRequest,
      pool.prepare(secondRequest, "normal"),
      async () => {
        secondStarted();
        await secondBlocked;
      },
      { priority: "normal" },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(pool.stats().bulkhead).toMatchObject({ inFlight: 1, pending: 1 });
    expect(
      pools.applyLimits([
        {
          pool: "scale-up",
          limits: { revision: 2, maxConcurrent: 2, maxQueue: 1 },
        },
      ]),
    ).toMatchObject({ applied: true });

    await secondDidStart;
    expect(pool.stats().bulkhead).toMatchObject({ inFlight: 2, pending: 0 });
    releaseSecond();
    releaseFirst();
    await Promise.all([first, second]);
  });

  it("rejects mismatched provenance before mutating any pool", () => {
    const pools = createPools([
      {
        name: "provenance-validation",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        initialRevision: 0,
      },
    ]);

    expect(() =>
      pools.applyLimits([
        {
          pool: "provenance-validation",
          limits: { revision: 1, maxConcurrent: 2, maxQueue: 0 },
          provenance: {
            source: "latchflo",
            grantId: "grant-wrong-revision",
            controllerEpoch: 1,
            revision: 2,
            expiresAt: "2026-07-24T18:00:00.000Z",
          },
        },
      ]),
    ).toThrow(/provenance\.revision must equal limits\.revision/);

    expect(pools.limits()["provenance-validation"]).toEqual({
      revision: 0,
      maxConcurrent: 1,
      maxQueue: 0,
    });
  });

  it("rejects retired provenance sources before mutating any pool", () => {
    for (const source of ["zab", "korrx"]) {
      const pools = createPools([
        {
          name: "retired-source-validation",
          modelPrefixes: ["gpt"],
          model: "gpt-4o",
          maxConcurrent: 1,
          initialRevision: 0,
        },
      ]);
      const retiredProvenance = {
        source,
        grantId: `retired-${source}-grant`,
        controllerEpoch: 1,
        revision: 1,
        expiresAt: "2026-07-25T18:00:00.000Z",
      } as unknown as AdmissionProvenance;

      expect(() =>
        pools.applyLimits([
          {
            pool: "retired-source-validation",
            limits: { revision: 1, maxConcurrent: 2, maxQueue: 0 },
            provenance: retiredProvenance,
          },
        ]),
      ).toThrow(/provenance\.source must be "latchflo"$/);

      expect(pools.limits()["retired-source-validation"]).toEqual({
        revision: 0,
        maxConcurrent: 1,
        maxQueue: 0,
      });
    }
  });

  it("accepts the latchflo provenance source", () => {
    for (const source of ["latchflo"] as const) {
      const pools = createPools([
        {
          name: `${source}-source-accepted`,
          modelPrefixes: ["gpt"],
          model: "gpt-4o",
          maxConcurrent: 1,
          initialRevision: 0,
        },
      ]);

      const result = pools.applyLimits([
        {
          pool: `${source}-source-accepted`,
          limits: { revision: 1, maxConcurrent: 4, maxQueue: 0 },
          provenance: {
            source,
            grantId: `grant-${source}`,
            controllerEpoch: 7,
            revision: 1,
            expiresAt: "2026-07-26T18:00:00.000Z",
          },
        },
      ]);

      expect(result.applied).toBe(true);
      expect(pools.limits()[`${source}-source-accepted`]).toEqual({
        revision: 1,
        maxConcurrent: 4,
        maxQueue: 0,
      });
    }
  });

  it("binds each admitted request to the exact Latchflo grant revision", async () => {
    const pools = createPools([
      {
        name: "provenance",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        initialRevision: 0,
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.get("provenance")!;
    const grantA: AdmissionProvenance = {
      source: "latchflo",
      grantId: "grant-a",
      controllerEpoch: 12,
      revision: 1,
      expiresAt: "2026-07-24T18:00:00.000Z",
    };
    const grantB: AdmissionProvenance = {
      source: "latchflo",
      grantId: "grant-b",
      controllerEpoch: 12,
      revision: 2,
      expiresAt: "2026-07-24T18:01:00.000Z",
    };

    expect(
      pools.applyLimits([
        {
          pool: "provenance",
          limits: { revision: 1, maxConcurrent: 1, maxQueue: 0 },
          provenance: grantA,
        },
      ]),
    ).toMatchObject({ applied: true });

    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let startedA!: () => void;
    const didStartA = new Promise<void>((resolve) => {
      startedA = resolve;
    });
    let contextA:
      | { limitRevision: number; provenance?: AdmissionProvenance }
      | undefined;
    const requestA = request("grant-a");
    const runA = pool.run(
      requestA,
      pool.prepare(requestA, "normal"),
      async (_signal, context) => {
        contextA = context;
        startedA();
        await holdA;
        return "a";
      },
      { priority: "normal" },
    );
    await didStartA;

    expect(
      pools.applyLimits([
        {
          pool: "provenance",
          limits: { revision: 2, maxConcurrent: 2, maxQueue: 0 },
          provenance: grantB,
        },
      ]),
    ).toMatchObject({ applied: true });

    expect(contextA).toMatchObject({
      limitRevision: 1,
      provenance: grantA,
    });
    releaseA();
    await runA;

    let contextB:
      | { limitRevision: number; provenance?: AdmissionProvenance }
      | undefined;
    const requestB = request("grant-b");
    await pool.run(
      requestB,
      pool.prepare(requestB, "normal"),
      async (_signal, context) => {
        contextB = context;
        return "b";
      },
      { priority: "normal" },
    );

    expect(contextB).toMatchObject({
      limitRevision: 2,
      provenance: grantB,
    });
    expect(pool.stats().tyr.provenance).toEqual({
      retainedRevisions: 2,
      current: grantB,
    });
  });

  it("uses native observe context and reports the applied limit revision", async () => {
    const pools = createPools([
      {
        name: "native-observe",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        initialRevision: 8,
        budget: 0,
        admissionMode: "observe",
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.get("native-observe")!;
    const llmRequest = request();
    const prepared = pool.prepare(llmRequest, "normal");

    await pool.run(
      llmRequest,
      prepared,
      async (_signal, context) => {
        expect(context).toMatchObject({
          admission: "bypassed",
          bypassReason: "budget_limit",
          limitRevision: 8,
        });
        expect(context?.admissionId).toMatch(/^shadow-/);
        context?.reportUsage({ input: 2, output: 1 });
        return "proxied";
      },
      { priority: "normal" },
    );

    expect(pool.stats().tyr.observe).toMatchObject({
      bypassed: 1,
      bypassedByReason: { budget_limit: 1 },
      usageReported: 1,
      totalInputTokens: 2,
      totalOutputTokens: 1,
    });
  });
});

describe("exact admission provenance", () => {
  it("records the exact applied limits and Latchflo grant before the callback runs", async () => {
    const pools = createPools([
      {
        name: "managed",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        initialRevision: 0,
        budget: 10_000,
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.get("managed")!;
    const grant: AdmissionProvenance = {
      source: "latchflo",
      grantId: "grant-successor-7",
      controllerEpoch: 3,
      revision: 7,
      expiresAt: "2026-08-19T20:00:00.000Z",
    };
    expect(
      pools.applyLimits([
        {
          pool: "managed",
          limits: {
            revision: 7,
            maxConcurrent: 4,
            maxQueue: 0,
            tokenBudget: { budget: 40_000, highPriorityReserve: 0 },
          },
          provenance: grant,
        },
      ]),
    ).toMatchObject({ applied: true });

    const llmRequest = request("provenance");
    const prepared = pool.prepare(llmRequest, "normal");
    let callbackAdmissionId: string | undefined;
    await pool.run(
      llmRequest,
      prepared,
      async (_signal, context) => {
        callbackAdmissionId = context?.admissionId;
        const evidence = pool.stats().tyr.admissionProvenance;
        expect(evidence.events).toHaveLength(1);
        expect(evidence.events[0]).toMatchObject({
          schema: "tyr.admission-provenance.v1",
          sequence: 1,
          admissionId: context?.admissionId,
          pool: "managed",
          priority: "normal",
          limitRevision: 7,
          limits: {
            revision: 7,
            maxConcurrent: 4,
            maxQueue: 0,
            tokenBudget: { budget: 40_000, highPriorityReserve: 0 },
          },
          grant,
        });
        expect(Date.parse(evidence.events[0]!.admittedAt)).not.toBeNaN();
        return undefined;
      },
      { priority: "normal" },
    );

    const evidence = pool.stats().tyr.admissionProvenance;
    expect(evidence).toMatchObject({
      capacity: MAX_RETAINED_ADMISSION_PROVENANCE_EVENTS,
      retained: 1,
      dropped: 0,
      captureFailures: 0,
      nextSequence: 2,
    });
    expect(evidence.events[0]?.admissionId).toBe(callbackAdmissionId);
  });

  it("attributes a queued waiter to the exact expansion grant that wakes it", async () => {
    const pools = createPools([
      {
        name: "queued-expansion",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
        maxQueue: 1,
        initialRevision: 0,
        budget: 10_000,
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.get("queued-expansion")!;

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstDidStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstRequest = request("first");
    const first = pool.run(
      firstRequest,
      pool.prepare(firstRequest, "normal"),
      async () => {
        firstStarted();
        await firstBlocked;
      },
      { priority: "normal" },
    );

    await firstDidStart;
    expect(pool.stats().bulkhead.inFlight).toBe(1);
    expect(pool.stats().tyr.admissionProvenance.events[0]).toMatchObject({
      limitRevision: 0,
    });

    let queuedAdmissionId: string | undefined;
    const queuedRequest = request("queued");
    const queued = pool.run(
      queuedRequest,
      pool.prepare(queuedRequest, "normal"),
      async (_signal, context) => {
        queuedAdmissionId = context?.admissionId;
      },
      { priority: "normal" },
    );

    for (let i = 0; i < 50 && pool.stats().bulkhead.pending !== 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(pool.stats().bulkhead).toMatchObject({ inFlight: 1, pending: 1 });

    const expansionGrant: AdmissionProvenance = {
      source: "latchflo",
      grantId: "queued-expansion-grant",
      controllerEpoch: 11,
      revision: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    expect(
      pools.applyLimits([
        {
          pool: "queued-expansion",
          limits: {
            revision: 1,
            maxConcurrent: 2,
            maxQueue: 1,
            tokenBudget: { budget: 10_000, highPriorityReserve: 0 },
          },
          provenance: expansionGrant,
        },
      ]),
    ).toMatchObject({ applied: true });

    await queued;
    const evidence = pool.stats().tyr.admissionProvenance;
    expect(evidence.events).toHaveLength(2);
    expect(evidence.events[0]).toMatchObject({ limitRevision: 0 });
    expect(evidence.events[1]).toMatchObject({
      admissionId: queuedAdmissionId,
      limitRevision: 1,
      limits: { revision: 1, maxConcurrent: 2, maxQueue: 1 },
      grant: expansionGrant,
    });

    releaseFirst();
    await first;
  });

  it("records the limits that admitted a call when newer limits arrive before its admit event", async () => {
    const pools = createPools([
      {
        name: "same-tick",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 2,
        initialRevision: 1,
        budget: 10_000,
        adaptiveEstimation: { enabled: false },
      },
    ]);
    const pool = pools.get("same-tick")!;
    const grant: AdmissionProvenance = {
      source: "latchflo",
      grantId: "grant-after-admission",
      controllerEpoch: 4,
      revision: 2,
      expiresAt: "2099-01-01T00:00:00.000Z",
    };

    // async-bulkhead-llm 3.18.2 and later decide a call that finds a free slot
    // when it is made, and emit its admit event one microtask later. These
    // limits are applied in between.
    const llmRequest = request("same tick");
    let callbackRevision: number | undefined;
    const running = pool.run(
      llmRequest,
      pool.prepare(llmRequest, "normal"),
      async (_signal, context) => {
        callbackRevision = context?.limitRevision;
      },
      { priority: "normal" },
    );
    expect(
      pools.applyLimits([
        {
          pool: "same-tick",
          limits: {
            revision: 2,
            maxConcurrent: 1,
            maxQueue: 0,
            tokenBudget: { budget: 5_000, highPriorityReserve: 0 },
          },
          provenance: grant,
        },
      ]),
    ).toMatchObject({ applied: true });
    await running;

    expect(callbackRevision).toBe(1);
    const evidence = pool.stats().tyr.admissionProvenance;
    expect(evidence).toMatchObject({
      retained: 1,
      captureFailures: 0,
      nextSequence: 2,
    });
    expect(evidence.events[0]).toMatchObject({
      limitRevision: 1,
      limits: {
        revision: 1,
        maxConcurrent: 2,
        maxQueue: 0,
        tokenBudget: { budget: 10_000, highPriorityReserve: 0 },
      },
    });
    // The grant belongs to revision 2, which did not admit this call.
    expect(evidence.events[0]).not.toHaveProperty("grant");

    // The next call is admitted under the newer limits and their grant.
    const nextRequest = request("next");
    await pool.run(
      nextRequest,
      pool.prepare(nextRequest, "normal"),
      async () => undefined,
      { priority: "normal" },
    );
    expect(pool.stats().tyr.admissionProvenance.events[1]).toMatchObject({
      limitRevision: 2,
      limits: {
        revision: 2,
        maxConcurrent: 1,
        maxQueue: 0,
        tokenBudget: { budget: 5_000, highPriorityReserve: 0 },
      },
      grant,
    });
  });

  it("does not report observe-mode bypasses as successful admissions", async () => {
    const pools = createPools([
      {
        name: "observe",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 0,
        admissionMode: "observe",
      },
    ]);
    const pool = pools.get("observe")!;
    const llmRequest = request();
    const prepared = pool.prepare(llmRequest, "normal");
    await pool.run(llmRequest, prepared, async () => undefined, { priority: "normal" });
    expect(pool.stats().tyr.admissionProvenance).toMatchObject({
      retained: 0,
      dropped: 0,
      captureFailures: 0,
      nextSequence: 1,
      events: [],
    });
  });

  it("bounds retained admission evidence and reports dropped records", async () => {
    const pools = createPools([
      {
        name: "bounded",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 1,
      },
    ]);
    const pool = pools.get("bounded")!;
    for (let index = 0; index <= MAX_RETAINED_ADMISSION_PROVENANCE_EVENTS; index += 1) {
      const llmRequest = request(String(index));
      await pool.run(
        llmRequest,
        pool.prepare(llmRequest, "normal"),
        async () => undefined,
        { priority: "normal" },
      );
    }
    const evidence = pool.stats().tyr.admissionProvenance;
    expect(evidence.retained).toBe(MAX_RETAINED_ADMISSION_PROVENANCE_EVENTS);
    expect(evidence.dropped).toBe(1);
    expect(evidence.events[0]?.sequence).toBe(2);
    expect(evidence.events.at(-1)?.sequence).toBe(
      MAX_RETAINED_ADMISSION_PROVENANCE_EVENTS + 1,
    );
  });
});

describe("v3.18 stop policy", () => {
  it("does not forward a stop policy from a limits update to the engine", async () => {
    const pools = createPools([
      {
        name: "unstopped",
        modelPrefixes: ["gpt"],
        model: "gpt-4o",
        maxConcurrent: 2,
        initialRevision: 1,
      },
    ]);
    const pool = pools.get("unstopped")!;

    let started!: () => void;
    const callbackStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: (value: string) => void;
    let callbackSignal: AbortSignal | undefined;
    const llmRequest = request();
    const running = pool.run(
      llmRequest,
      pool.prepare(llmRequest, "normal"),
      (signal) => {
        callbackSignal = signal;
        started();
        return new Promise<string>((resolve) => {
          finish = resolve;
        });
      },
      { priority: "normal" },
    );
    await callbackStarted;

    // The engine would stop the running call on the next timer tick if this
    // policy reached it: the snapshot leaves one call above maxConcurrent 0.
    const result = pools.applyLimits([
      {
        pool: "unstopped",
        limits: {
          revision: 2,
          maxConcurrent: 0,
          maxQueue: 0,
          stop: { takeBackGraceMs: 0 },
        },
      },
    ]);
    expect(result).toMatchObject({ applied: true });
    expect(pools.limits().unstopped).toEqual({
      revision: 2,
      maxConcurrent: 0,
      maxQueue: 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(callbackSignal?.aborted ?? false).toBe(false);
    expect(pool.stats().llm.stopped).toBeUndefined();

    finish("done");
    await expect(running).resolves.toBe("done");
  });
});
