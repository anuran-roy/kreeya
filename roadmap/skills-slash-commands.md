# Built-in skill slash commands

[Back to roadmap](README.md) · Tracking issue: [#38](https://github.com/anuran-roy/kreeya/issues/38)

## Problem

Skill support isn't polished yet. Users should be able to run a skill directly with `/<SKILL_NAME>`.

## Scope: built-in skills only

`/<SKILL_NAME>` will only work for skills that ship with Kreeya. Skills found in a repository or a user's skill folders are untrusted text: Kreeya stages them until a person approves them. A slash command that runs a repository skill directly would skip that approval. See [Isolating skills and project instructions](../docs/diving-deeper/design/isolating-skills-and-project-instructions.md) and [Managing skills and instructions](../docs/diving-deeper/apis/managing-skills-and-instructions.md).

## Goals

- [ ] Register each built-in skill as a slash command.
- [ ] Show built-in skills in the slash command suggestions, with their descriptions.
- [ ] Pass any text after the command to the skill as arguments.
- [ ] Clear message when someone types `/<name>` for a skill that isn't built in.

## Open questions

- What happens when a built-in skill's name clashes with an existing slash command?
