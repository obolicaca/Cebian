import { readFileSync } from 'node:fs';
import ts from 'typescript';

const consumers = [
  'components/chat/ComposerUploadButton.tsx',
  'components/settings/backup/BackupPanel.tsx',
];
const inputs = process.argv.slice(2);
const bypassMethods = new Set(['showOpenFilePicker', 'showDirectoryPicker']);

function isFileValue(node) {
  if (node && ts.isJsxExpression(node)) node = node.expression;
  return node && ts.isStringLiteralLike(node) && node.text.toLowerCase() === 'file';
}

for (const path of inputs.length ? inputs : consumers) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node) {
    const rawInput = (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      && node.tagName.getText(source) === 'input'
      && node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute)
        && attribute.name.getText(source) === 'type' && isFileValue(attribute.initializer));
    const lowLevelImport = ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && /(?:^|\/)lib\/browser\/file-picker(?:\.[cm]?[jt]s)?$/.test(node.moduleSpecifier.text);
    const directPicker = (ts.isPropertyAccessExpression(node) && bypassMethods.has(node.name.text))
      || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        && bypassMethods.has(node.argumentExpression.text))
      || (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)
        && bypassMethods.has((node.propertyName ?? node.name).getText(source).replace(/^['"]|['"]$/g, '')));
    if (rawInput || lowLevelImport || directPicker) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      console.error(`${path}:${line + 1}:${character + 1} 使用 @/components/common/BrowserFilePicker，并在按钮点击时调用它提供的 open()。`);
      process.exitCode = 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
