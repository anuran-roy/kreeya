# Models and credentials

These entries cover failures between the daemon and the model provider. Setup is in [Connecting a model on first run](../getting-started.md#connecting-a-model-on-first-run).

## Missing credential

**Symptom.** A turn fails with `Missing credential "<provider>". Run /login <provider>.`

**Cause.** The daemon found no key for the model's provider, either in `~/.kreeya/auth.json` or in the provider's environment variable.

**Fix.** Run `/login <provider> <key>`, or export the variable before starting `kreeya` or `kreeyad`:

| Provider | Variables checked |
|---|---|
| `openrouter` | `OPENROUTER_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `google`, `google-studio` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` |
| `google-vertex` | `GOOGLE_VERTEX_ACCESS_TOKEN`, `GOOGLE_CLOUD_ACCESS_TOKEN` |
| `bedrock` | `AWS_BEARER_TOKEN_BEDROCK`, `BEDROCK_API_KEY` |

A running `kreeyad` keeps the environment it started with. Restart it after exporting a new variable, or use `/login`, which takes effect on the next turn.

## The first prompt opens the model picker

**Symptom.** Sending a prompt opens `/models` instead of starting a turn.

**Cause.** `preferences.model` is still `"default"`, which `bootstrap.sh` writes and which names no model.

**Fix.** Pick a model in the picker, or run `/model <provider>/<id>`. The choice is saved to `config.json`.

## A turn ends without edits

**Symptom.** A reasoning model thinks at length, then the turn ends with no edits or an unfinished reply.

**Cause.** The model ran out of output tokens. A model id missing from Kreeya's catalog gets a 16,384-token output cap and a 128k context window, and a reasoning model can spend the whole cap thinking.

**Fix.** Set the model's published limits under its provider:

```json
{
  "rootServices": {
    "providers": {
      "openrouter": {
        "models": {
          "deepseek/deepseek-v4.1-flash-1214": { "contextWindow": 1048576, "maxOutputTokens": 393216 }
        }
      }
    }
  }
}
```

The model picker shows each model's context window. Check the provider's model page for the output limit. `/thinking low` also leaves more of the budget for the answer.

## /model saved to the global config, not the repository's

**Symptom.** The repository has a `.kreeya/config.json`, but `/model` (or a UI toggle) reports that it saved to your global `.kreeya/config.json`.

**Cause.** The repository is untrusted. Kreeya sends every `nearest` config write for an untrusted repository to the global config. UI preferences in an untrusted repository's config are ignored anyway.

**Fix.** Run `/trust` if the repository should carry its own model choice, then run `/model` again.
