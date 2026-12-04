F="$1/node_modules/@earendil-works/pi-ai/dist/utils/overflow.js"
grep -q "tokens per minute" "$F" && exit 0
sed -i "/const NON_OVERFLOW_PATTERNS = \[/a\    /tokens per minute/i, // Cerebras TPM 429 is rate limiting, not context overflow" "$F"
grep -n "tokens per minute" "$F"
