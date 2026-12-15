// 木の絵。画像は使わず、育ち具合（0〜1）から毎回SVGで描く。
// 色は style.css の --leaf-1 などで決める（暗い画面用の色もそちら）。

const GROUND = 262;       // 地面の高さ
const CENTER = 160;       // 木の中心

// 葉のかたまり。after は生えはじめる育ち具合、tone は緑の濃さ
const LEAVES = [
  { x: 160, y: 128, r: 40, after: 0.12, tone: 1 },
  { x: 122, y: 122, r: 36, after: 0.22, tone: 1 },
  { x: 200, y: 120, r: 37, after: 0.30, tone: 1 },
  { x: 96, y: 146, r: 25, after: 0.48, tone: 1 },
  { x: 226, y: 146, r: 26, after: 0.56, tone: 1 },
  { x: 138, y: 86, r: 35, after: 0.36, tone: 2 },
  { x: 186, y: 84, r: 36, after: 0.44, tone: 2 },
  { x: 160, y: 58, r: 31, after: 0.62, tone: 2 },
  { x: 112, y: 104, r: 22, after: 0.68, tone: 3 },
  { x: 150, y: 66, r: 19, after: 0.76, tone: 3 },
  { x: 196, y: 76, r: 20, after: 0.82, tone: 3 },
];
// 実がなる場所。参加した人数分だけ使う
const FRUITS = [[128, 132], [196, 126], [160, 92], [100, 142], [222, 144], [140, 70], [190, 66], [164, 140]];

const clamp = (n, min = 0, max = 1) => Math.min(max, Math.max(min, n));
const ease = n => 1 - (1 - clamp(n)) ** 2;
const f = n => n.toFixed(1);

// 幹と葉。地面から生えた1本の木。base は幹と双葉、crown は風で揺れる葉と実
function treePieces(growth, fruits = 0) {
  const p = clamp(growth);
  const tall = 0.12 + 0.88 * ease(p / 0.85);
  const wide = 0.16 + 0.84 * ease(p);
  const at = (x, y) => [CENTER + (x - CENTER) * tall, GROUND - (GROUND - y) * tall];

  const trunk = `
    <g transform="translate(${CENTER} ${GROUND}) scale(${wide.toFixed(3)} ${tall.toFixed(3)})">
      <path class="bark" d="M-15 2C-10 -24 -10 -60 -8 -92L-40 -132L-34 -138L-5 -108L-4 -150H5L6 -112L38 -142L44 -136L9 -90C10 -58 11 -24 16 2Z"/>
      <path class="bark-dark" d="M4 2C6 -30 5 -60 4 -92L9 -90C10 -58 11 -24 16 2Z"/>
    </g>`;

  // 小さいうちは双葉
  const sprout = clamp(1 - (p - 0.14) / 0.1);
  const [sx, sy] = at(CENTER, 112);
  const twin = sprout > 0 ? `
    <g transform="translate(${f(sx)} ${f(sy)}) scale(${(sprout * (0.7 + p * 3)).toFixed(2)})">
      <path class="leaf-2" d="M0 2C-4 -14 -20 -18 -30 -12C-26 0 -12 6 0 2Z"/>
      <path class="leaf-3" d="M0 2C4 -16 20 -20 32 -14C27 0 12 6 0 2Z"/>
    </g>` : '';

  const leaves = LEAVES.map(leaf => {
    const size = ease((p - leaf.after) / 0.3);
    if (size <= 0) return '';
    const [x, y] = at(leaf.x, leaf.y);
    return `<circle class="leaf-${leaf.tone}" cx="${f(x)}" cy="${f(y)}" r="${f(leaf.r * size)}"/>`;
  }).join('');

  const berries = FRUITS.slice(0, fruits)
    .map(([x, y]) => `<circle class="fruit" cx="${x}" cy="${y}" r="8"/>`).join('');
  return { base: trunk + twin, crown: leaves + berries };
}

function treeParts(growth, fruits = 0) {
  const { base, crown } = treePieces(growth, fruits);
  return `${base}<g class="sway">${crown}</g>`;
}

function stumpParts(x, size = 1) {
  return `
    <g transform="translate(${x} ${GROUND}) scale(${size.toFixed(2)})">
      <path class="bark" d="M-17 -22H17C17 -10 19 -2 24 4H-24C-19 -2 -17 -10 -17 -22Z"/>
      <ellipse class="cut" cx="0" cy="-22" rx="17" ry="6"/>
      <ellipse class="ring" cx="0" cy="-22" rx="9" ry="3"/>
    </g>`;
}

const GRASS = `<path class="ground" d="M-400 264H0C60 252 110 250 160 254C220 258 270 254 320 262H720V420H-400Z"/>`;
const scene = (inner, label, id = '') => `
  <svg class="scene" ${id ? `id="${id}"` : ''} viewBox="0 0 320 284" role="img" aria-label="${label}">${inner}</svg>`;

// 集中中の木。育ち具合は setGrowth で少しずつ変える。前回切られていたら、横に切り株が残る
export function growingTree({ stump = false } = {}) {
  return scene(`${GRASS}${stump ? stumpParts(58) : ''}<g class="tree"><g class="base"></g><g class="sway"></g></g>`, '育っている途中の木', 'tree');
}

export function setGrowth(growth) {
  const svg = document.getElementById('tree');
  if (!svg) return;
  const step = Math.round(clamp(growth) * 400); // 400段階より細かい変化は見えないので描き直さない
  if (svg.dataset.step === String(step)) return;
  svg.dataset.step = step;
  const { base, crown } = treePieces(step / 400);
  svg.querySelector('.base').innerHTML = base;
  svg.querySelector('.sway').innerHTML = crown; // 揺れている枠はそのまま、中身だけ差し替える
}

// 切り倒された木
export function felledTree(growth) {
  const p = clamp(growth, 0.1);
  const size = 0.86;
  const thick = 0.4 + 0.6 * ease(p); // 細い木には小さい切り株
  return scene(`
    <svg width="320" height="276"><g transform="translate(${80 - CENTER} 0)">
      <g class="felled"><g transform="translate(${CENTER} ${f(GROUND - 22 * thick)}) scale(${size}) translate(${-CENTER} ${-GROUND})">${treeParts(p)}</g></g>
    </g></svg>
    ${GRASS}
    ${stumpParts(80, thick)}
    <g transform="translate(80 ${f(GROUND - 22 * thick)})"><g class="axe">
      <path class="handle" d="M-3 -10L-46 -42L-42 -47L2 -15Z"/>
      <path class="blade" d="M-9 -22L2 -27C5 -16 6 -6 2 4L-16 -5C-13 -10 -11 -16 -9 -22Z"/>
    </g></g>`, '切り倒された木と切り株');
}

// 育ちきった木。参加した人数分の実がなる
export function grownTree(people) {
  const falling = [[70, 0], [118, 1.4], [206, 0.7], [250, 2.1], [160, 2.8]]
    .map(([x, delay]) => `<path class="falling leaf-3" style="animation-delay:${delay}s" d="M${x} 60c8 -4 14 0 15 6c-8 3 -14 0 -15 -6Z"/>`).join('');
  return scene(`${GRASS}<g class="tree">${treeParts(1, people)}</g>${falling}`, '大きく育った木');
}

// グループの森。完走1回につき1本
export function forest(count, max = 14) {
  const shown = Math.min(count, max);
  const width = 24;
  const trees = Array.from({ length: shown }, (_, i) => {
    const h = [30, 24, 34, 27, 22][(i * 3 + 1) % 5];
    const x = i * width + 14;
    return `
      <rect class="bark" x="${x - 1.5}" y="${44 - h * 0.5}" width="3" height="${h * 0.5}"/>
      <circle class="leaf-${(i % 3) + 1}" cx="${x}" cy="${44 - h * 0.72}" r="${h * 0.34}"/>`;
  }).join('');
  if (!count) {
    // まだ1本もないときは芽だけ
    return `<svg class="forest" viewBox="0 0 340 30" role="img" aria-label="芽"><path class="soil" d="M0 27H340"/><path class="leaf-1" d="M15 27V14h2V27Z"/><path class="leaf-2" d="M16 16C15 8 8 5 2 7C4 13 10 17 16 16Z"/><path class="leaf-3" d="M16 15C17 6 24 3 31 5C29 12 22 16 16 15Z"/></svg>`;
  }
  return `<svg class="forest" viewBox="0 0 ${max * width + 4} 48" role="img" aria-label="${count}本の森"><path class="soil" d="M0 45H${max * width + 4}"/>${trees}</svg>`;
}
