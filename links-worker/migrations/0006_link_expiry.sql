-- Milkbox Pro link service: links that expire (phase 5). `links.expires_at`
-- has been there since 0002; this finds the ones that are due without
-- reading every link. See docs/SHORT_LINKS_SPEC.md, "Lifecycle".

CREATE INDEX links_by_expiry ON links(expires_at) WHERE expires_at IS NOT NULL;
