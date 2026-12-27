// Paths in a first export and in every subsequent public commit. A new opaque asset needs
// a review of its contents and metadata, not just an extension or a matching file signature.
import { createHash } from 'node:crypto';

const binary = new Map([
  ['ui/mock/files/Архив отчёта.zip', '8b0a8f8ec918b6b11d4ec52c0990e315f0e93f06db608e8fb7ed1debe223a6bc'],
  ['ui/mock/files/Замеры кэша.xlsx', '3de0fc8eca09d310093311f0676d8577f248c11f660e5cf0ba2eb2fe8b99911e'],
  ['ui/mock/files/Итоги квартала.docx', '5ac12acd80bfdde2b73eb1a3f30e787cf8dd005187d9c239e607508bc9de3781'],
  ['ui/mock/files/Кэш — итоги.pptx', '86f95389fc8d5dbf68e51043c8f5d25680e96489a8f01910eab4924a1433cdf0'],
  ['ui/mock/files/магазин.db', 'e2f3738ba3090adf36e58bf530bcd2e622fef5e79806322bfa5b3711badd1996'],
  ['ui/mock/files/Отчёт кэша.pdf', 'cef846f8a6676f9f7b320a23b0103b31b16afed67fe7c1210ee5011ca61fb1b2'],
  ['docs/readme/intro.avif', '46aba5cea87d7f81855bad972f76ee4479b060283152099de53126394d11aec4'],
  ['docs/readme/intro.mp4', 'e51d426e2bf69560ef18e803fa1f3017aa71a2632d23051bc136641edd79915e'],
  ['docs/readme/shot-board.webp', '0e28895fb9b78b6792057e38c8c1542640e8963dc93dc7454ada370dc65d1c0a'],
  ['docs/readme/shot-graph.webp', '564e0fe4aa73395ecdecb23fc6f9c0b11e0c2fbc857e932c56163e639c9c7765'],
  ['docs/readme/shot-phone.webp', '592ed6a60b4073f1dffa7ee5b470109fe927b4de74ed0255d24d540b59db5f64'],
  ['docs/readme/shot-sessions.webp', '9ad601d50a305e0fb67590feca9b704c996c7aa436a5e2b114d718054148c2de'],
  ['ui/public/apple-touch-icon.png', 'ac336cc5d5b7b220592c292d89e4318b3338319dafc3d4a671abf420e24971e4'],
  ['ui/public/favicon.ico', '948f97d120d4eee3487e518d5817e13ce127e1b4f504b03b63e6393cc7c169a8'],
  ['ui/public/icon-16.png', '2c261cc9679c5c4ab1201d220e10b878c11a28b283c7496ccdabc1f6587fa96b'],
  ['ui/public/icon-192.png', '77c84f3f389ef936dc6f378ab5e7ea227ff225398eaef8b5efd36f73072503d5'],
  ['ui/public/icon-32.png', 'eeabddf2306c2dcc8092cf03df839a0127efd0d8f43843e78af68ffc233ee0ef'],
  ['ui/public/icon-48.png', '2af5ba1e932edc82d1cccbb7dc12c36283911b9eca45157fc175835eae12488c'],
  ['ui/public/icon-512.png', 'b57955741aab13660179ec4f6842fd6300056c24ab06003324be6a721a99971d'],
  ['ui/public/icon-maskable-512.png', '50f2f225c66380d8a0b0e82172a0b71948cb560cc21066580e18b00abd46ff78'],
  ['ui/src/fonts/CascadiaMono.woff2', '7d4986a68fbbd674c90cdd8cd5d4a28c698640d3472572b006d2978006049799'],
  ['ui/src/fonts/GolosText.woff2', '6536b2308326d7e22d8556ab60806d563ab821073ebf96d8f079cd58a631d075'],
]);

const named = new Set([
  '.gitattributes', '.gitignore', '.github/workflows/ci.yml', 'LICENSE', 'README.md', 'SPEC.md',
  'CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md',
  'package.json', 'package-lock.json', 'tsconfig.json', 'vitest.config.ts',
  'scripts/publish.mjs', 'scripts/public-files.mjs', 'scripts/public-sync.mjs', 'scripts/version.mjs', 'scripts/release.mjs',
  'scripts/merge-check.mjs', 'scripts/public.gitignore', 'scripts/generate-mock-files.py',
  'docs/readme/src/.gitignore', 'ui/DESIGN.md', 'ui/tsconfig.json', 'ui/index.html', 'ui/showcase.html',
  'ui/vite.config.ts', 'ui/vite.showcase.config.ts', 'ui/vitest.config.ts', 'ui/public/manifest.webmanifest',
  'ui/public/sw.js', 'ui/public/favicon.svg', 'ui/src/fonts/OFL.txt', 'ui/src/fonts/OFL-GolosText.txt',
]);

const textPaths = [
  /^src\/.+\.(?:ts|cs|ps1|sh)$/,
  /^src\/server\/review\/fixtures\/[\w-]+\.mjs$/,
  /^src\/server\/providers\/fixtures\/[\w-]+\.json$/,
  /^test\/.+\.ts$/,
  /^fixtures\/(?:[^/]+\.(?:mjs|json)|(?:agy|chat|codex|helpers|hooks|records|screens)\/.+\.(?:jsonl?|mjs|md|txt))$/,
  /^fixtures\/repo\/\.qed\/(?:config\.yaml|tasks\/T-\d+\.md|decisions\/D-[\dT-]+\.md)$/,
  /^examples\/(?:README\.md|(?:[\w-]+\/)*[\w-]+\.example\.(?:json|ya?ml|mjs|ps1|sh))$/,
  /^output-styles\/[\w-]+\.md$/,
  /^skills\/qed-[\w-]+\/(?:[\w-]+\.md|templates\/[\w-]+\.html)$/,
  /^docs\/readme\/(?:[\w-]+\.svg|src\/[\w-]+\.(?:mjs|py|html))$/,
  /^docs\/.+\.md$/,
  /^ui\/(?:src\/.+\.(?:tsx?|css)|design\/[\w-]+\.md|icon\/[\w-]+\.(?:svg|mjs))$/,
  /^ui\/mock\/(?:[\w-]+\.mjs|files\/[^/]+\.(?:md|ts|json))$/,
];

// Only these explicitly private trees disappear in the one-time export.
// A release from the public origin must reject them, even if they were added with git add -f.
export const privateTree = (p) => /^(?:\.qed|\.claude|private|ui\/screenshots|docs\/telegram)(?:\/|$)/.test(p);

export function publicType(p) {
  if (/[\\:\x00-\x1f\x7f\ufffd]/.test(p) || p.split('/').some((s) => !s || /[ .]$/.test(s))) return null;
  if (named.has(p)) return 'text';
  if (binary.has(p)) return 'binary';
  if (/^fixtures\/agy\/[\w-]+\.data\/brain\/dddddddd-0000-4000-8000-\d{12}\/\.system_generated\/(?:logs\/transcript\.jsonl|(?:messages|subagents)\/(?:read|dddddddd-0000-4000-8000-\d{12})\.json)$/.test(p)) return 'text';
  if (p.startsWith('fixtures/repo/.qed/')) return textPaths.some((re) => re.test(p)) ? 'text' : null;
  if (p.split('/').some((s) => /^(?:\.|node_modules$|dist(?:$|\.)|coverage$)/i.test(s))) return null;
  return textPaths.some((re) => re.test(p)) ? 'text' : null;
}

export function approvedBinary(p, bytes) {
  return createHash('sha256').update(bytes).digest('hex') === binary.get(p);
}
