import { describe, expect, it } from "vitest";
import { providerPurchaseCategory } from "@/modules/purchases/domain/provider-category";
describe("classificação inicial da instituição", () => {
  it.each([["Groceries","alimentacao"],["Food delivery","alimentacao"],["Taxi and ride-hailing","transporte"],
    ["Vehicle maintenance","transporte"],["Healthcare","saude"],["Pharmacy","saude"],["School","educacao"],
    ["Video streaming","lazer"],["Houseware","moradia"],["Shopping","outros"],["Tax on financial operations","outros"]])("traduz %s sem inferir pelo comerciante",(label,category)=>{
      expect(providerPurchaseCategory(label!)).toBe(category);
    });
  it.each([null,"","Unknown","New category","Supermarket Groceries"]) ("não inventa classificação para %s",label=>{
    expect(providerPurchaseCategory(label)).toBe("sem-categoria");
  });
});
