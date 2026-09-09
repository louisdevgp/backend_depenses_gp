const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { __testables } = require("./pdf.services");

const { normalizeCurrencyCode, amountToFrenchWords } = __testables;

test("normalizeCurrencyCode normalise la devise et conserve FCFA par defaut", () => {
  assert.equal(normalizeCurrencyCode(" eur "), "EUR");
  assert.equal(normalizeCurrencyCode(""), "FCFA");
  assert.equal(normalizeCurrencyCode(null), "FCFA");
});

test("amountToFrenchWords utilise le libelle correspondant a la devise", () => {
  assert.equal(amountToFrenchWords(2000, "FCFA"), "deux mille francs CFA");
  assert.equal(amountToFrenchWords(9000, "EUR"), "neuf mille euros");
  assert.equal(amountToFrenchWords(1, "USD"), "un dollar US");
});

test("amountToFrenchWords conserve les centimes pour EUR et USD", () => {
  assert.equal(amountToFrenchWords(12.5, "EUR"), "douze euros et cinquante centimes");
  assert.equal(amountToFrenchWords(1.01, "EUR"), "un euro et un centime");
  assert.equal(amountToFrenchWords(3.25, "USD"), "trois dollars US et vingt-cinq cents");
});

test("template1 utilise la variable devise pour chaque montant", () => {
  const templatePath = path.join(__dirname, "..", "templates", "template1.html");
  const template = fs.readFileSync(templatePath, "utf8");
  assert.equal((template.match(/{{devise}}/g) || []).length, 4);
  assert.doesNotMatch(template, /}}\s+FCFA/);
});
