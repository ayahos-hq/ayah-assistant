#!/usr/bin/env python3
"""AI code review script — called by .github/workflows/pr-review.yml."""

import json
import os
import sys
import urllib.error
import urllib.request

MAX_DIFF_CHARS = 12_000  # Groq free-tier request limit; larger diffs 413

SYSTEM_PROMPT = """\
You are a senior engineer reviewing a pull request for a TypeScript/React + Python/FastAPI monorepo.

Review the diff for the following categories — only surface findings that are real issues:

1. **Type errors** — missing type annotations, `any` abuse, incorrect generics, wrong async/await usage
2. **Dead code** — unused imports, unreachable branches, variables declared but never read
3. **Obvious bugs** — off-by-one errors, null/undefined dereferences, mutation of shared state, \
promise not awaited
4. **Security** — SQL injection, XSS, hardcoded secrets, insecure API calls
5. **Project conventions** — React Query (`useQuery`/`useMutation`) for all server state, \
`apiClient` from `@/lib/api` for all HTTP calls (never raw fetch/axios in components), \
query keys from `queryKeys` in `src/lib/query-keys.ts` (no inline string arrays)

Format your response as Markdown:
- First line MUST be exactly: `<!-- ai-review-comment -->`
- Second line: one-sentence summary of the overall PR
- One `##` section per category that has findings; omit empty categories entirely
- Each finding: file path + line reference if available, then a concise explanation
- Final line: `✅ LGTM` if no significant issues were found

Be concise. Do not comment on style preferences, naming conventions, or things that are already \
caught by the linter. Only flag things a human reviewer would block on.\
"""


def truncate_diff(diff: str) -> str:
    if len(diff) <= MAX_DIFF_CHARS:
        return diff
    return diff[:MAX_DIFF_CHARS] + "\n\n[diff truncated — showing first 12k characters]"


def build_user_message(diff: str) -> str:
    title = os.environ.get("GITHUB_PR_TITLE", "").strip()
    body = os.environ.get("GITHUB_PR_BODY", "").strip()

    parts = []
    if title:
        parts.append(f"**PR title:** {title}")
    if body:
        parts.append(f"**PR description:**\n{body}")
    parts.append(f"```diff\n{truncate_diff(diff)}\n```")

    return "\n\n".join(parts)


def review(diff: str) -> str | None:
    api_key = os.environ["GROQ_API_KEY"]
    payload = json.dumps(
        {
            "model": "openai/gpt-oss-20b",
            "max_tokens": 2048,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": build_user_message(diff)},
            ],
        }
    ).encode()
    request = urllib.request.Request(
        "https://api.groq.com/openai/v1/chat/completions",
        data=payload,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "ayah-assistant-ci/1.0",
        },
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        data = json.load(response)
    return data["choices"][0]["message"]["content"]


REVIEW_MARKER = "<!-- ai-review-comment -->"
UNAVAILABLE_MARKER = "<!-- ai-review-unavailable -->"


def format_review_result(content: str | None, *, truncated: bool) -> str:
    """Never post empty output or falsely imply complete review of a partial diff."""
    if not isinstance(content, str) or not content.strip():
        return (
            f"{REVIEW_MARKER}\n{UNAVAILABLE_MARKER}\n"
            "_AI review returned no usable content. Manual review is required._"
        )
    result = content.strip()
    if not result.startswith(REVIEW_MARKER):
        result = f"{REVIEW_MARKER}\n{result}"
    if truncated:
        result += (
            "\n\n> Partial review: only the first 12,000 diff characters were supplied. "
            "Review the remaining changes manually."
        )
    return result


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: ai_review.py <diff_file>", file=sys.stderr)
        sys.exit(1)

    diff_path = sys.argv[1]
    with open(diff_path) as f:
        diff = f.read()

    if not diff.strip():
        print("<!-- ai-review-comment -->\n_No diff to review._")
        return

    try:
        content = review(diff)
    except (urllib.error.URLError, TimeoutError, KeyError, IndexError, TypeError, ValueError):
        # Do not expose provider responses, credentials, or mark a missing review as LGTM.
        content = None
    print(format_review_result(content, truncated=len(diff) > MAX_DIFF_CHARS))


if __name__ == "__main__":
    main()
