-- Apply after stock_trace_results has been initialized, before enabling shadow review.
CREATE TABLE IF NOT EXISTS stock_trace_refutations (
    run_id uuid PRIMARY KEY,
    result_id uuid NOT NULL REFERENCES stock_trace_results(result_id) ON DELETE CASCADE,
    engine_version text NOT NULL,
    model text NOT NULL,
    report jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_trace_refutations_history
    ON stock_trace_refutations(result_id, created_at DESC);
