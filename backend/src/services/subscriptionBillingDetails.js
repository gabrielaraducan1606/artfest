// backend/src/services/subscriptionBillingDetails.js
//
// Datele de client pentru factura de abonament. Sursa unică: VendorBilling („Setări -> Date facturare”),
// inclusiv județul și localitatea (VendorBilling.county / city). Tabela veche VendorBillingLocality nu se
// mai citește: valorile ei au fost copiate o singură dată de migrația 20261217120000, iar modificările
// ulterioare ale furnizorului se salvează doar în VendorBilling.
//
// Datele complete sunt cerute doar înainte de o achiziție nouă de abonament plătit. Lipsa lor nu
// afectează magazinul, vânzările, facturile de comision, schimbările de plan sau reînnoirile.

import { prisma as defaultPrisma } from "../db.js";

const text = (value) => String(value ?? "").trim();

export async function getBillingDetails({ db = defaultPrisma, vendorId }) {
  const billing = await db.vendorBilling.findUnique({ where: { vendorId } });
  const details = {
    name: text(billing?.companyName || billing?.vendorName || billing?.contactPerson),
    vatCode: text(billing?.cui),
    regCom: text(billing?.regCom),
    isTaxPayer: billing?.vatStatus === "payer",
    address: text(billing?.address),
    email: text(billing?.email),
    county: text(billing?.county),
    city: text(billing?.city),
    country: "Romania",
  };
  const required = ["name", "address", "email", "county", "city"];
  if (billing?.sellerType === "verified_business") required.push("vatCode");
  return { details, missing: required.filter((key) => !details[key]) };
}
