import scope from '../brazil-sea-scope.json' with {type:'json'};

const fields = Object.entries(scope.documentRoute.fields);
const separator = new RegExp(scope.documentRoute.split);

// Keep the printed field as evidence. A repeated field must agree across
// languages before it can select a route in a structured packing list.
export function readDocumentRoute(text) {
  const result = {};
  let hasForeignLabel = false;
  for (const line of text.split(separator)) {
    const match = /^([^:：=]{1,48})[:：=](.*)$/u.exec(line.trim());
    if (!match) continue;
    const label = match[1].trim().toLowerCase();
    for (const [name, field] of fields) {
      const foreign = field.labels.includes(label);
      if (!foreign && !field.chineseLabels.includes(label)) continue;
      hasForeignLabel ||= foreign;
      const literal = match[2].trim().replace(/\.$/, '').toLowerCase();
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
