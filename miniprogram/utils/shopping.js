// 买菜清单：把菜篮里几道菜的原料合并起来，再和家里的库存对一对。
// - 同一清单键只显示一行；同单位的数字用量按份数汇总，「适量」这类原样列出
// - 库存里有的 → 「家里有」，本次仍要买或库存用完了的 → 放进「要买的」
// - 调料、库存里又没记录的 → 单独一组，点「有」加进库存，以后就不再提醒

const OPTIONAL_NOTE = /^(?:可选|可不放|可不加|可省略|备用)$/;
const PREP_NOTE = /^(?:洗净|沥干|擦干|焯水|解冻|切(?:成)?(?:薄片|厚片|片|丝|条|段|小块|块|小丁|丁|末|碎)|剁碎|拍碎)(?:备用)?$/;

// 「全脂，备用」只保留「全脂」。保留未识别的描述，以免合并不同规格。
function qualifierOf(text) {
  return text.split(/[，,、；;]/)
    .map((part) => part.trim())
    .filter((part) => part && !OPTIONAL_NOTE.test(part) && !PREP_NOTE.test(part))
    .join("，");
}

// 用同一个名字合并食材并对比库存。带嵌套括号的描述整体保留。
function baseName(name) {
  let depth = 0;
  return String(name || "")
    .replace(/\(/g, "（")
    .replace(/\)/g, "）")
    .replace(/(\s*)（([^（）]*)）|[（）]|\s+/g, (match, spaces, text) => {
      if (text !== undefined) {
        if (depth > 0) return match;
        const qualifier = qualifierOf(text);
        return qualifier ? `（${qualifier}）` : spaces;
      }
      if (match === "（") depth += 1;
      if (match === "）") depth = Math.max(0, depth - 1);
      return match;
    })
    .trim();
}

// 普通食材沿用旧键。有规格的食材用 i0 开头，避免套用旧版泛称的库存和勾选。
function keyOf(name) {
  const s = baseName(name);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  const prefix = /[（）]/.test(s) ? "i0" : "i";
  return prefix + (h >>> 0).toString(36);
}

// "3" → 3，"1.5" → 1.5，"1/2" → 0.5；「适量」「少许」之类返回 null
function parseAmount(text) {
  const s = String(text == null ? "" : text).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const m = /^(\d+)\/(\d+)$/.exec(s);
  if (m && Number(m[2]) > 0) return Number(m[1]) / Number(m[2]);
  return null;
}

function formatNumber(n) {
  const rounded = Math.round(n * 100) / 100;
  return String(rounded || Number(n.toPrecision(2)));
}

function formatAmounts(amounts, texts) {
  return amounts.map(({ unit, amount }) => formatNumber(amount) + unit).concat(texts).join(" + ");
}

function purchaseState(need, saved, amountText) {
  // 旧勾选没有保存用量，只能按当前一整行视为买齐。
  if (saved === true) return { checked: true, boughtText: amountText, remainingText: "" };
  if (!saved || !Array.isArray(saved.amounts) || !Array.isArray(saved.texts)) {
    return { checked: false, boughtText: "", remainingText: amountText };
  }

  const boughtByUnit = new Map();
  saved.amounts.forEach((line) => {
    if (line && typeof line.unit === "string" && Number.isFinite(line.amount) && line.amount >= 0) {
      boughtByUnit.set(line.unit, line.amount);
    }
  });
  const bought = [];
  const remaining = [];
  need.amounts.forEach(({ unit, amount }) => {
    const paid = boughtByUnit.get(unit);
    if (paid === undefined) {
      remaining.push({ unit, amount });
      return;
    }
    if (paid > 0) bought.push({ unit, amount: paid });
    const left = amount - paid;
    // 同一个分数拆成多道菜相加时，消掉浮点运算留下的极小差值。
    if (left > amount * Number.EPSILON * 4) remaining.push({ unit, amount: left });
  });
  const boughtTexts = [];
  const remainingTexts = [];
  need.texts.forEach((text) => (saved.texts.includes(text) ? boughtTexts : remainingTexts).push(text));
  return {
    checked: remaining.length === 0 && remainingTexts.length === 0,
    boughtText: formatAmounts(bought, boughtTexts),
    remainingText: formatAmounts(remaining, remainingTexts),
  };
}

// planned: [{ dish, qty }]，qty 是点了几份（1 份 = 菜谱里写的用量）
// checked、extras 来自 services/plan.js；pantry 来自 services/pantry.js 的 getItems()
// 食材勾选写入行的 checkValue，保留各单位的数字总量和文本用量；自加项仍写 true。
function buildShoppingList(planned, checked, extras, pantry, shoppingOverrides = {}) {
  const stock = pantry || {};
  const map = new Map();
  planned.forEach(({ dish, qty }) => {
    dish.ingredients.forEach((ing) => {
      const name = ing.name.trim();
      if (!name) return;
      const key = keyOf(name);
      let entry = map.get(key);
      if (!entry) {
        entry = { name, seasoning: true, sums: new Map(), texts: new Set(), dishes: new Set() };
        map.set(key, entry);
      } else if (entry.name !== name) {
        entry.name = baseName(entry.name) || entry.name;
      }
      if (ing.type !== "seasoning") entry.seasoning = false; // 有一道菜把它当主料/辅料，就算要买的
      const unit = ing.unit || "";
      const n = parseAmount(ing.amount);
      const sum = n === null ? null : (entry.sums.get(unit) || 0) + n * qty;
      if (Number.isFinite(sum)) {
        entry.sums.set(unit, sum);
      } else {
        const text = `${ing.amount || ""}${unit}`.trim();
        if (text) entry.texts.add(text);
      }
      entry.dishes.add(dish.name);
    });
  });

  const buy = [];
  const unknown = [];
  const stocked = [];
  map.forEach((entry, key) => {
    const item = stock[key];
    const buyAnyway = !!(item && item.inStock && shoppingOverrides[key] === true);
    const checkValue = {
      amounts: Array.from(entry.sums, ([unit, amount]) => ({ unit, amount })),
      texts: Array.from(entry.texts),
    };
    const amountText = formatAmounts(checkValue.amounts, checkValue.texts);
    const row = {
      key,
      name: entry.name,
      amountText,
      checkValue,
      dishesText: Array.from(entry.dishes).join("、"),
      ...purchaseState(checkValue, checked[key], amountText),
      outOfStock: !!item && !item.inStock,
      buyAnyway,
    };
    if (item && item.inStock && !buyAnyway) stocked.push(row);
    else if (!item && entry.seasoning) unknown.push(row);
    else buy.push(row);
  });
  const extraItems = Object.keys(extras)
    .map((key) => ({
      key,
      name: extras[key].name,
      createdAt: extras[key].createdAt,
      checkValue: true,
      checked: checked[key] === true,
      amountText: "",
      boughtText: "",
      remainingText: "",
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
  // 勾掉（买到）的沉到每组最下面，没买的一直在上面
  const sink = (list) => list.filter((i) => !i.checked).concat(list.filter((i) => i.checked));
  const todo = buy.concat(unknown, extraItems);
  return {
    buy: sink(buy), // 要买的
    unknown: sink(unknown), // 调料，库存里没记录：家里有的话点「有」
    stocked, // 家里有，不用买
    extras: sink(extraItems), // 自己加的
    total: todo.length,
    done: todo.filter((i) => i.checked).length,
    hasUnbought: {
      buy: buy.some((i) => !i.checked),
      unknown: unknown.some((i) => !i.checked),
    },
  };
}

module.exports = { buildShoppingList, parseAmount, keyOf, baseName };
