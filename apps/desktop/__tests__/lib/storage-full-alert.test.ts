import { Alert } from "react-native";
import { englishNativeTranslator } from "@drafto/shared/i18n/native";

import {
  STORAGE_FULL_ALERT_DEDUPE_MS,
  resetStorageFullAlert,
  showStorageFullAlert,
} from "@/lib/storage-full-alert";

describe("showStorageFullAlert", () => {
  beforeEach(() => {
    resetStorageFullAlert();
    jest.spyOn(Alert, "alert").mockImplementation(() => {});
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("shows the alert with the given message", () => {
    showStorageFullAlert("Storage full: test", englishNativeTranslator);
    expect(Alert.alert).toHaveBeenCalledWith("Storage Full", "Storage full: test");
  });

  it("drops a second alert within the window, then shows the next one", () => {
    showStorageFullAlert("first", englishNativeTranslator);
    showStorageFullAlert("second", englishNativeTranslator);
    expect(Alert.alert).toHaveBeenCalledTimes(1);

    (Date.now as jest.Mock).mockReturnValue(1_000_000 + STORAGE_FULL_ALERT_DEDUPE_MS);
    showStorageFullAlert("third", englishNativeTranslator);
    expect(Alert.alert).toHaveBeenCalledTimes(2);
    expect(Alert.alert).toHaveBeenLastCalledWith("Storage Full", "third");
  });
});
