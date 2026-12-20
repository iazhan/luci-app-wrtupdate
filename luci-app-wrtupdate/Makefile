# SPDX-License-Identifier: MIT
#
# LuCI frontend for generic online firmware upgrade (wrtupdate).

include $(TOPDIR)/rules.mk

PKG_VERSION:=1.0.0
PKG_RELEASE:=1

LUCI_TITLE:=LuCI support for generic online firmware upgrade (wrtupdate)
LUCI_DEPENDS:=+luci-base +wrtupdate
PKGARCH:=all
LUCI_PKGARCH:=all
PKG_LICENSE:=MIT
PKG_MAINTAINER:=AZhan <xigchn@163.com>

# Works both when cloned into package/luci-app-wrtupdate and when placed in a feed.
LUCI_MK:=$(wildcard $(TOPDIR)/feeds/luci/luci.mk)
ifeq ($(LUCI_MK),)
LUCI_MK:=$(wildcard ../../luci.mk)
endif
ifeq ($(LUCI_MK),)
$(error luci.mk not found: enable the OpenWrt luci feed first)
endif
include $(LUCI_MK)

# call BuildPackage - OpenWrt buildroot signature
