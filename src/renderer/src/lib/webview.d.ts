import type { DetailedHTMLProps, HTMLAttributes } from "react";

/**
 * Electron 的 <webview> 是自定义元素，React 不认识它。
 * 这里补齐 JSX 类型，属性名保持 Electron 的小写约定。
 */
declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      webview: DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        src?: string;
        partition?: string;
        allowpopups?: string;
        nodeintegration?: string;
        webpreferences?: string;
        disablewebsecurity?: string;
      };
    }
  }
}
