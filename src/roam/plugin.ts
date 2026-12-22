import { plugin } from "@earendil-works/pi-roam/v1";

/** 插件里所有名字的前缀。单独一个文件，不导入插件的其他文件，避免循环依赖。 */
export const endpointsPlugin = plugin("posvdm.endpoints");
