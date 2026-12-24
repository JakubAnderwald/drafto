import type { ReactNode } from "react";
import { Card, CardBody } from "@/components/ui/card";

/** A highlighted block inside a long-form document. */
export function Callout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Card className="text-fg my-6">
      <CardBody className="px-6 py-5">{children}</CardBody>
    </Card>
  );
}
