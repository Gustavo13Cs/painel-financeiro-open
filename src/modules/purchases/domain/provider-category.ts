import type { ExpenseCategory } from "./purchase";

/** Exact provider labels only. Local classifications are applied before this fallback. */
const translations: Readonly<Record<string, ExpenseCategory>> = {
  "Accomodation": "outros", "Automotive": "transporte", "Clothing": "outros", "Digital services": "outros",
  "Eating out": "alimentacao", "Electronics": "outros", "Food and drinks": "alimentacao", "Food delivery": "alimentacao",
  "Gaming": "lazer", "Gas stations": "transporte", "Groceries": "alimentacao", "Healthcare": "saude",
  "Houseware": "moradia", "Music streaming": "lazer", "Online shopping": "outros", "Pharmacy": "saude",
  "School": "educacao", "Shopping": "outros", "Tax on financial operations": "outros", "Taxi and ride-hailing": "transporte",
  "Telecommunications": "moradia", "Vehicle maintenance": "transporte", "Video streaming": "lazer", "Wellness and fitness": "saude",
};
export function providerPurchaseCategory(label: string | null): ExpenseCategory {
  return label && Object.hasOwn(translations, label) ? translations[label]! : "sem-categoria";
}
