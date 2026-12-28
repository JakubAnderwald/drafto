import { LocalizedError } from "@/lib/user-message";

/** The user refused access to their photos. */
export class PhotoPermissionError extends LocalizedError {
  constructor() {
    super(({ t }) => t("native.attachment.photosDenied"));
    this.name = "PhotoPermissionError";
  }
}
