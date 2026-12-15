import { createController } from "./controller.mjs";

const controller = createController(chrome);
const ignoreFailure = (promise) => promise.catch(() => {});

chrome.runtime.onInstalled.addListener(() => ignoreFailure(controller.onInstalled()));
chrome.runtime.onStartup.addListener(() => ignoreFailure(controller.onStartup()));
chrome.alarms.onAlarm.addListener((alarm) => ignoreFailure(controller.onAlarm(alarm)));
chrome.contextMenus.onClicked.addListener((info, tab) =>
    ignoreFailure(controller.onContextClick(info, tab)),
);
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    controller.dispatch(message, sender).then(sendResponse, () =>
        sendResponse({
            ok: false,
            error: {
                code: "EXTENSION_ERROR",
                message: "扩展后台未确认操作结果，请重新打开 popup 核对。",
            },
        }),
    );
    return true;
});
