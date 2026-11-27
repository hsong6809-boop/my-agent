const { RuntimeError } = require("./errors");

/** @type {Array<[number, number]>} */
const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(expression, [minimum, maximum], index) {
  const values = new Set();
  for (const piece of expression.split(",")) {
    if (!piece) throw new RuntimeError("INVALID_CRON", `cron 第 ${index + 1} 段为空`, { status: 400 });
    const [base, stepText] = piece.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1 || step > maximum - minimum + 1) {
      throw new RuntimeError("INVALID_CRON", `cron 步长非法: ${piece}`, { status: 400 });
    }
    let start;
    let end;
    if (base === "*") {
      start = minimum;
      end = maximum;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) {
        throw new RuntimeError("INVALID_CRON", `cron 范围非法: ${piece}`, { status: 400 });
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
    } else {
      start = Number(base);
      end = start;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < minimum || end > maximum || start > end) {
      throw new RuntimeError("INVALID_CRON", `cron 值非法: ${piece}`, { status: 400 });
    }
    for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
  }
  return values;
}

function parseCron(expression) {
  if (typeof expression !== "string") {
    throw new RuntimeError("INVALID_CRON", "cron 必须是 5 字段字符串", { status: 400 });
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new RuntimeError("INVALID_CRON", "cron 必须是 5 字段字符串", { status: 400 });
  }
  return fields.map((field, index) => parseField(field, FIELD_RANGES[index], index));
}

function matchesCron(parsed, date) {
  const [minute, hour, day, month, weekday] = parsed;
  const dayMatch = day.has(date.getUTCDate());
  const weekdayMatch = weekday.has(date.getUTCDay());
  const dayOfMonthRestricted = parsed[2].size < 31;
  const dayOfWeekRestricted = parsed[4].size < 7;
  const calendarMatch =
    dayOfMonthRestricted && dayOfWeekRestricted
      ? dayMatch || weekdayMatch
      : dayMatch && weekdayMatch;
  return (
    minute.has(date.getUTCMinutes()) &&
    hour.has(date.getUTCHours()) &&
    month.has(date.getUTCMonth() + 1) &&
    calendarMatch
  );
}

function nextCronRun(expression, after = new Date()) {
  const parsed = typeof expression === "string" ? parseCron(expression) : expression;
  const date = new Date(after);
  date.setUTCMilliseconds(0);
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const limit = new Date(date.getTime() + 5 * 366 * 24 * 60 * 60 * 1000);
  while (date <= limit) {
    if (matchesCron(parsed, date)) return date;
    date.setUTCMinutes(date.getUTCMinutes() + 1);
  }
  throw new RuntimeError("INVALID_CRON", "cron 在五年内没有可执行时间", { status: 400 });
}

module.exports = { parseCron, matchesCron, nextCronRun };
