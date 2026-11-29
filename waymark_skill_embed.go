package waymarkskill

import "embed"

// Files contains the publishable skill. Keep this list explicit so internal
// reference archives are not shipped to installed copies.
//
//go:embed .skills/waymark/SKILL.md .skills/waymark/agents/openai.yaml .skills/waymark/references/report-kinds.md
var Files embed.FS
