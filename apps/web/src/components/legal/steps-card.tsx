import type { ReactNode } from "react";
import { Card, CardBody } from "@/components/ui/card";

/** A card for one platform's numbered steps in a long-form document. */
export function StepsCard({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Card>
      <CardBody className="p-6">{children}</CardBody>
    </Card>
  );
}
