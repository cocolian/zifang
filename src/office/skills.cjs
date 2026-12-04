'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const names = ['word', 'excel', 'powerpoint', 'pdf'];

async function collectSkills() {
  return Promise.all(names.map(async name => {
    const location = path.join(__dirname, 'skills', name, 'SKILL.md');
    const file = await fs.readFile(location, 'utf8');
    const info = /^---\r?\nname: ([a-z-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]+)$/.exec(file);
    if (!info || info[1] !== name) throw Error('内置技能定义无效');
    return { id: name, name, description: info[2], path: location, content: info[3].trim() };
  }));
}

module.exports = { collectSkills };
