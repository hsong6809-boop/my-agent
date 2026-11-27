const fs = require("fs");
const path = require("path");

class AtomicJsonStore {
  constructor(filePath, defaultValue = {}) {
    this.filePath = filePath;
    this.defaultValue = defaultValue;
  }

  read() {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch {
      for (let i = 1; i <= 3; i++) {
        try {
          return JSON.parse(fs.readFileSync(`${this.filePath}.bak.${i}`, "utf8"));
        } catch {}
      }
      return structuredClone(this.defaultValue);
    }
  }

  write(value) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    try {
      if (fs.existsSync(this.filePath)) {
        fs.copyFileSync(this.filePath, `${this.filePath}.bak.1`);
      }
      fs.renameSync(temp, this.filePath);
    } catch (err) {
      try {
        fs.unlinkSync(temp);
      } catch {}
      throw err;
    }
    return value;
  }

  update(mutator) {
    const current = this.read();
    const next = mutator(current);
    this.write(next);
    return next;
  }
}

module.exports = { AtomicJsonStore };
