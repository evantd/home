---
name: implement
description: Implementation agent. Writes, tests, and iterates until verification passes.
model: "llama-server-dedicated/brain"
mode: all
temperature: 0.7
permission:
  edit: allow
  bash: allow
prompt:
  file: ../prompts/implement.md
---
