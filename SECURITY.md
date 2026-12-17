# Security policy

## Supported version

Milkbox is a continuously deployed web application. The current `main` branch,
the revision published at <https://milkbox.stuntcamp.app>, and the Milkbox Pro
service at <https://mb.direct> (`links-worker/`) are supported. Older
revisions and locally modified builds are not maintained.

## Reporting a vulnerability

Please use [GitHub private vulnerability reporting][report] rather than opening
a public issue. Include reproduction steps, affected browsers or platforms,
the expected impact, and any suggested mitigation.

You should receive an acknowledgement within seven days. Please allow time to
investigate and deploy a fix before publishing details.

Do not include access tokens, upgrade codes, OneDrive content, account
details, or other personal data in a report.

## Reporting a misused short link

If a Milkbox short link, at `mb.direct` or on a Pro user's own domain, leads to
phishing, malware, spam or anything else that breaks the law or harms people,
email <abuse@mb.direct> with the link. You don't need a GitHub account for
this. Use GitHub's private reporting above for vulnerabilities in Milkbox or
`mb.direct` themselves.

[report]: https://github.com/kypflug/milkbox/security/advisories/new
