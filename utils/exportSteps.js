const fs = require('fs/promises');

function serializeSteps(steps) {
  return `${JSON.stringify(Array.isArray(steps) ? steps : [], null, 2)}\n`;
}

async function saveStepsToFile(filePath, steps) {
  await fs.writeFile(filePath, serializeSteps(steps), 'utf8');
  return filePath;
}

module.exports = {
  saveStepsToFile,
  serializeSteps,
};
