import { beforeEach,describe,expect,it,vi } from "vitest";
const mocks=vi.hoisted(()=>({sources:vi.fn(),repo:vi.fn(),workspace:vi.fn(),sync:vi.fn()}));
vi.mock("@/server/sheets-composition",()=>({ensureSheetSources:mocks.sources}));
vi.mock("@/server/installments-composition",()=>({getInstallmentsRepository:mocks.repo}));
vi.mock("@/server/overview-composition",()=>({syncOverviewToSheets:mocks.sync}));
import { deliverResponsibilityToSheets } from "@/server/responsibility-sheet-delivery";
const owner={ownerId:"delivery-owner"};
beforeEach(()=>{vi.resetAllMocks();mocks.sources.mockResolvedValue([{id:"old",year:2026},{id:"current",year:2027},{id:"future",year:2028},{id:"unrelated",year:2029}]);mocks.repo.mockResolvedValue({workspace:mocks.workspace});mocks.workspace.mockResolvedValue({plans:[{id:"plan",anchorMonth:"2027-11",anchorNumber:1,totalInstallments:4,effectiveLastMonth:"2028-02"}]});mocks.sync.mockResolvedValue({written:1,unchanged:0,deferred:[]});});
describe("entrega da projeção pessoal após decisão local",()=>{
  it("envia somente o mês de uma compra no ano autorizado",async()=>{
    expect(await deliverResponsibilityToSheets(owner,"2027-01")).toBe(false);expect(mocks.sync).toHaveBeenCalledExactlyOnceWith(owner,"current",expect.any(String),"2027-01");
  });
  it("plano que cruza anos atualiza os anos afetados sem tocar outros anos",async()=>{
    expect(await deliverResponsibilityToSheets(owner,"2027-11","plan")).toBe(false);
    expect(mocks.sync).toHaveBeenCalledTimes(2);expect(mocks.sync).toHaveBeenNthCalledWith(1,owner,"current",expect.any(String),undefined);expect(mocks.sync).toHaveBeenNthCalledWith(2,owner,"future",expect.any(String),undefined);
  });
  it.each(["failure","deferred","missing"])("informa pendência %s sem lançar falha após o salvamento",async reason=>{
    if(reason==="failure")mocks.sync.mockRejectedValue(new Error("provider"));
    if(reason==="deferred")mocks.sync.mockResolvedValue({written:0,unchanged:0,deferred:[{reason:"coverage"}]});
    if(reason==="missing")mocks.sources.mockResolvedValue([]);
    expect(await deliverResponsibilityToSheets(owner,"2027-01")).toBe(true);
  });
});
