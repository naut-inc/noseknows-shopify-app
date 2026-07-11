import { Prisma, type PrismaClient } from "@prisma/client";

export type LineReservation =
  | "ok"
  | "LINE_ALREADY_LINKED"
  | "CUSTOMER_ALREADY_LINKED";

export async function reserveLineIdentity(
  db: PrismaClient,
  lineUserId: string,
  customerGid: string,
  retries = 2,
): Promise<LineReservation> {
  const byLine = await db.lineIdentity.findUnique({ where: { lineUserId } });
  if (byLine && byLine.shopifyCustomerId !== customerGid) {
    return "LINE_ALREADY_LINKED";
  }
  const byCustomer = await db.lineIdentity.findUnique({
    where: { shopifyCustomerId: customerGid },
  });
  if (byCustomer && byCustomer.lineUserId !== lineUserId) {
    return "CUSTOMER_ALREADY_LINKED";
  }
  if (byLine || byCustomer) return "ok";

  try {
    await db.lineIdentity.create({
      data: { lineUserId, shopifyCustomerId: customerGid },
    });
    return "ok";
  } catch (error) {
    if (
      retries > 0 &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return reserveLineIdentity(db, lineUserId, customerGid, retries - 1);
    }
    throw error;
  }
}
