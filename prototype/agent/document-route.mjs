import scope from '../brazil-sea-scope.json' with {type:'json'};

const fields = Object.entries(scope.documentRoute.fields);
const separator = new RegExp(scope.documentRoute.split);

function normalizedField(value) {
  return value.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

// Keep the printed field as evidence. A repeated field must agree across
// languages before it can select a route in a structured packing list.
export function readDocumentRoute(text) {
  const result = {};
  let hasForeignLabel = false;
  for (const line of text.split(separator)) {
    const match = /^([^:：=]+)[:：=](.*)$/u.exec(line.trimStart())
      ?? /^([^\t]+)\t+(.*)$/u.exec(line.trimStart());
    if (!match) continue;
    const label = normalizedField(match[1]);
    for (const [name, field] of fields) {
      const foreign = field.labels.includes(label);
      if (!foreign && !field.chineseLabels.includes(label)) continue;
      hasForeignLabel ||= foreign;
      const literal = normalizedField(match[2]).replace(/\.$/, '');
      const value = Object.hasOwn(field.values, literal) ? field.values[literal] : '';
      const entry = result[name];
      if (entry) {
        if (entry.value !== value) entry.value = '';
        entry.lines.push(line.trim());
      } else {
        result[name] = {value, lines: [line.trim()]};
      }
    }
  }
  return hasForeignLabel ? result : {};
}
