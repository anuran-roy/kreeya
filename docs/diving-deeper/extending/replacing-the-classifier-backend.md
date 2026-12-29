# Replacing the classifier backend

## Intent

The safety classifier is a separate process behind a small socket contract, so you can swap the scorer without touching the daemon. Where the classifier sits in the gate, and what happens when it fails, is in [Gating commands with ExecPolicy and the safety classifier](../design/gating-commands-with-exec-policy-and-classifier.md).

## Choosing an integration path (`RiskScorer`)

Three integration paths share the same JSON-over-UDS contract on `rootServices.classifierSocket`:

1. **Built-in default (zero setup):** `kreeya` and `kreeyad` auto-start `HeuristicRiskScorer` when no external listener answers on `classifier.sock`.
2. **Local OpenAI-compatible guard model (`LlamaServerScorer`):** Set `KREEYA_CLASSIFIER_URL` (for example `http://127.0.0.1:8787`), `KREEYA_CLASSIFIER_MODEL`, and optional `KREEYA_CLASSIFIER_API_KEY`. Both standalone `kreeya-classifier` and auto-started embedded classifiers pick up these variables and send strict `json_schema` scoring requests to `/v1/chat/completions`.
3. **Custom classifier daemon:** Implement `RiskScorer` (`modelId`, `warmup()`, `score(req, signal)`, `health()`) and pass it to `startClassifierDaemon({ riskScorer })`, or run any external UDS server on `rootServices.classifierSocket` that handles `{"op":"health"}` and `ClassifierRequestSchema` payloads.
