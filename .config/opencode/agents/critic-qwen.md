---
name: critic-qwen
description: Reviews plans, code, or proposals with qwen-moe (Qwen4-35B-A3B). Provides alternative critique perspective for diversity.
model: "llama-server/qwen-moe"
mode: all
temperature: 0.5
permission:
  edit: allow
  bash: allow
prompt:
  file: ../prompts/critic.md
---
