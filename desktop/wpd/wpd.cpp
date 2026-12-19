// MyFujiWpd — talks to the camera through the standard Windows portable-device driver (WPD),
// so MyFuji works over USB without replacing the camera's driver.
// PTP operations are sent with the WPD MTP extension commands (they accept any opcode,
// including Fujifilm vendor ones). The driver opens the PTP session itself.
//
// Line protocol on stdin/stdout (UTF-8, one request -> one reply):
//   LIST                                  -> DEV\t<id>\t<name>\t<maker> ... then END
//   OPEN\t<id>                            -> OK | ERR\t<message>
//   EXEC\t<op>\t<p1,p2,..>\t<N|R|W>\t<b64> -> RES\t<code>\t<p1,p2,..>\t<b64 data or ->  | ERR\t<message>
//        N = no data phase, R = data from camera, W = data to camera (<b64> carries it, else "-")
//   CLOSE                                 -> OK
#define _WIN32_WINNT 0x0A00
#define WINVER 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <PortableDeviceApi.h>
#include <PortableDevice.h>
#include <WpdMtpExtensions.h>
#include <wrl/client.h>
#include <cstdio>
#include <cstdint>
#include <string>
#include <vector>
#include <iostream>
#include <sstream>

#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "PortableDeviceGUIDs.lib")

using Microsoft::WRL::ComPtr;

static std::string utf8(const wchar_t* w) {
  if (!w) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
  std::string s(n > 0 ? n - 1 : 0, '\0');
  if (n > 1) WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
  return s;
}
static std::wstring wide(const std::string& s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
  std::wstring w(n > 0 ? n - 1 : 0, L'\0');
  if (n > 1) MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &w[0], n);
  return w;
}
static std::string clean(std::string s) { for (auto& c : s) if (c == '\t' || c == '\n' || c == '\r') c = ' '; return s; }

static const char* B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static std::string b64enc(const std::vector<uint8_t>& d) {
  std::string o; o.reserve((d.size() + 2) / 3 * 4);
  size_t i = 0;
  for (; i + 2 < d.size(); i += 3) {
    uint32_t v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
    o += B64[v >> 18]; o += B64[(v >> 12) & 63]; o += B64[(v >> 6) & 63]; o += B64[v & 63];
  }
  if (i < d.size()) {
    uint32_t v = d[i] << 16; if (i + 1 < d.size()) v |= d[i + 1] << 8;
    o += B64[v >> 18]; o += B64[(v >> 12) & 63];
    o += (i + 1 < d.size()) ? B64[(v >> 6) & 63] : '='; o += '=';
  }
  return o;
}
static std::vector<uint8_t> b64dec(const std::string& s) {
  static int T[256]; static bool init = false;
  if (!init) { for (int i = 0; i < 256; i++) T[i] = -1; for (int i = 0; i < 64; i++) T[(uint8_t)B64[i]] = i; init = true; }
  std::vector<uint8_t> o; o.reserve(s.size() * 3 / 4);
  uint32_t v = 0; int bits = 0;
  for (unsigned char c : s) { int x = T[c]; if (x < 0) continue; v = (v << 6) | x; bits += 6; if (bits >= 8) { bits -= 8; o.push_back((v >> bits) & 0xFF); } }
  return o;
}
static std::vector<std::string> split(const std::string& s, char d) {
  std::vector<std::string> r; std::string cur; std::istringstream is(s);
  while (std::getline(is, cur, d)) r.push_back(cur);
  return r;
}
static std::string hrmsg(HRESULT hr) { char b[32]; sprintf_s(b, "0x%08lX", (unsigned long)hr); return b; }

static ComPtr<IPortableDevice> g_dev;

static void cmdList() {
  ComPtr<IPortableDeviceManager> mgr;
  if (FAILED(CoCreateInstance(CLSID_PortableDeviceManager, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&mgr)))) { std::cout << "END\n"; return; }
  mgr->RefreshDeviceList();
  DWORD n = 0;
  mgr->GetDevices(nullptr, &n);
  std::vector<PWSTR> ids(n);
  if (n && SUCCEEDED(mgr->GetDevices(ids.data(), &n))) {
    for (DWORD i = 0; i < n; i++) {
      DWORD len = 0; std::wstring name, maker;
      mgr->GetDeviceFriendlyName(ids[i], nullptr, &len);
      if (len) { name.resize(len); mgr->GetDeviceFriendlyName(ids[i], &name[0], &len); name.resize(wcslen(name.c_str())); }
      len = 0;
      mgr->GetDeviceManufacturer(ids[i], nullptr, &len);
      if (len) { maker.resize(len); mgr->GetDeviceManufacturer(ids[i], &maker[0], &len); maker.resize(wcslen(maker.c_str())); }
      std::cout << "DEV\t" << clean(utf8(ids[i])) << "\t" << clean(utf8(name.c_str())) << "\t" << clean(utf8(maker.c_str())) << "\n";
      CoTaskMemFree(ids[i]);
    }
  }
  std::cout << "END\n";
}

static void cmdOpen(const std::string& id) {
  if (g_dev) { g_dev->Close(); g_dev.Reset(); }
  ComPtr<IPortableDeviceValues> client;
  HRESULT hr = CoCreateInstance(CLSID_PortableDeviceValues, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&client));
  if (FAILED(hr)) { std::cout << "ERR\tvalues " << hrmsg(hr) << "\n"; return; }
  client->SetStringValue(WPD_CLIENT_NAME, L"MyFuji");
  client->SetUnsignedIntegerValue(WPD_CLIENT_MAJOR_VERSION, 1);
  client->SetUnsignedIntegerValue(WPD_CLIENT_MINOR_VERSION, 0);
  client->SetUnsignedIntegerValue(WPD_CLIENT_REVISION, 0);
  client->SetUnsignedIntegerValue(WPD_CLIENT_SECURITY_QUALITY_OF_SERVICE, SECURITY_IMPERSONATION);
  client->SetUnsignedIntegerValue(WPD_CLIENT_DESIRED_ACCESS, GENERIC_READ | GENERIC_WRITE);
  ComPtr<IPortableDevice> dev;
  hr = CoCreateInstance(CLSID_PortableDeviceFTM, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dev));
  if (FAILED(hr)) { std::cout << "ERR\tdevice " << hrmsg(hr) << "\n"; return; }
  hr = dev->Open(wide(id).c_str(), client.Get());
  if (hr == E_ACCESSDENIED) {
    client->SetUnsignedIntegerValue(WPD_CLIENT_DESIRED_ACCESS, GENERIC_READ);
    hr = dev->Open(wide(id).c_str(), client.Get());
  }
  if (FAILED(hr)) { std::cout << "ERR\topen " << hrmsg(hr) << "\n"; return; }
  g_dev = dev;
  std::cout << "OK\n";
}

static HRESULT newValues(ComPtr<IPortableDeviceValues>& v, const PROPERTYKEY& cmd) {
  HRESULT hr = CoCreateInstance(CLSID_PortableDeviceValues, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&v));
  if (FAILED(hr)) return hr;
  v->SetGuidValue(WPD_PROPERTY_COMMON_COMMAND_CATEGORY, cmd.fmtid);
  v->SetUnsignedIntegerValue(WPD_PROPERTY_COMMON_COMMAND_ID, cmd.pid);
  return S_OK;
}
static HRESULT send(IPortableDeviceValues* p, ComPtr<IPortableDeviceValues>& r) {
  HRESULT hr = g_dev->SendCommand(0, p, &r);
  if (FAILED(hr)) return hr;
  HRESULT inner = S_OK;
  if (SUCCEEDED(r->GetErrorValue(WPD_PROPERTY_COMMON_HRESULT, &inner)) && FAILED(inner)) return inner;
  return S_OK;
}
static void respond(IPortableDeviceValues* r, const std::vector<uint8_t>& data, bool withData) {
  ULONG code = 0;
  r->GetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_RESPONSE_CODE, &code);
  std::string ps;
  ComPtr<IPortableDevicePropVariantCollection> rp;
  if (SUCCEEDED(r->GetIPortableDevicePropVariantCollectionValue(WPD_PROPERTY_MTP_EXT_RESPONSE_PARAMS, &rp)) && rp) {
    DWORD n = 0; rp->GetCount(&n);
    for (DWORD i = 0; i < n; i++) {
      PROPVARIANT pv; PropVariantInit(&pv);
      if (SUCCEEDED(rp->GetAt(i, &pv))) { if (i) ps += ","; ps += std::to_string((unsigned long)pv.ulVal); }
      PropVariantClear(&pv);
    }
  }
  std::cout << "RES\t" << code << "\t" << ps << "\t" << (withData && !data.empty() ? b64enc(data) : "-") << "\n";
}

static void cmdExec(unsigned op, const std::vector<unsigned>& params, char mode, const std::vector<uint8_t>& out) {
  if (!g_dev) { std::cout << "ERR\tnot open\n"; return; }
  ComPtr<IPortableDevicePropVariantCollection> pc;
  CoCreateInstance(CLSID_PortableDevicePropVariantCollection, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&pc));
  for (unsigned x : params) { PROPVARIANT pv; PropVariantInit(&pv); pv.vt = VT_UI4; pv.ulVal = x; pc->Add(&pv); }

  const PROPERTYKEY& start = mode == 'R' ? WPD_COMMAND_MTP_EXT_EXECUTE_COMMAND_WITH_DATA_TO_READ
    : mode == 'W' ? WPD_COMMAND_MTP_EXT_EXECUTE_COMMAND_WITH_DATA_TO_WRITE
    : WPD_COMMAND_MTP_EXT_EXECUTE_COMMAND_WITHOUT_DATA_PHASE;
  ComPtr<IPortableDeviceValues> p, r;
  HRESULT hr = newValues(p, start);
  if (FAILED(hr)) { std::cout << "ERR\t" << hrmsg(hr) << "\n"; return; }
  p->SetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_OPERATION_CODE, op);
  p->SetIPortableDevicePropVariantCollectionValue(WPD_PROPERTY_MTP_EXT_OPERATION_PARAMS, pc.Get());
  if (mode == 'W') p->SetUnsignedLargeIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_TOTAL_DATA_SIZE, out.size());
  hr = send(p.Get(), r);
  if (FAILED(hr)) { std::cout << "ERR\tstart " << hrmsg(hr) << "\n"; return; }
  if (mode == 'N') { respond(r.Get(), {}, false); return; }

  LPWSTR ctx = nullptr;
  if (FAILED(r->GetStringValue(WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT, &ctx))) { std::cout << "ERR\tno transfer context\n"; return; }
  std::vector<uint8_t> data;
  const ULONG CH = 256 * 1024;
  if (mode == 'R') {
    ULONGLONG total = 0;
    r->GetUnsignedLargeIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_TOTAL_DATA_SIZE, &total);
    std::vector<uint8_t> buf(CH);
    for (; total != 0;) {
      ULONG want = CH;
      if (total && total != (ULONGLONG)-1 && total - data.size() < want) want = (ULONG)(total - data.size());
      if (want == 0) break;
      ComPtr<IPortableDeviceValues> rp, rr;
      newValues(rp, WPD_COMMAND_MTP_EXT_READ_DATA);
      rp->SetStringValue(WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT, ctx);
      rp->SetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_NUM_BYTES_TO_READ, want);
      rp->SetBufferValue(WPD_PROPERTY_MTP_EXT_TRANSFER_DATA, buf.data(), want);
      if (FAILED(send(rp.Get(), rr))) break;
      ULONG got = 0;
      rr->GetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_NUM_BYTES_READ, &got);
      BYTE* b = nullptr; DWORD bl = 0;
      if (got && SUCCEEDED(rr->GetBufferValue(WPD_PROPERTY_MTP_EXT_TRANSFER_DATA, &b, &bl)) && b) {
        data.insert(data.end(), b, b + (got < bl ? got : bl));
        CoTaskMemFree(b);
      }
      if (got < want) break;
    }
  } else {
    size_t off = 0;
    while (off < out.size()) {
      ULONG n = (ULONG)((out.size() - off) < CH ? (out.size() - off) : CH);
      ComPtr<IPortableDeviceValues> wp, wr;
      newValues(wp, WPD_COMMAND_MTP_EXT_WRITE_DATA);
      wp->SetStringValue(WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT, ctx);
      wp->SetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_NUM_BYTES_TO_WRITE, n);
      wp->SetBufferValue(WPD_PROPERTY_MTP_EXT_TRANSFER_DATA, const_cast<BYTE*>(out.data() + off), n);
      hr = send(wp.Get(), wr);
      if (FAILED(hr)) break;
      off += n;
    }
  }
  ComPtr<IPortableDeviceValues> ep, er;
  newValues(ep, WPD_COMMAND_MTP_EXT_END_DATA_TRANSFER);
  ep->SetStringValue(WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT, ctx);
  CoTaskMemFree(ctx);
  hr = send(ep.Get(), er);
  if (FAILED(hr)) { std::cout << "ERR\tend " << hrmsg(hr) << "\n"; return; }
  respond(er.Get(), data, mode == 'R');
}

int main() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  std::ios::sync_with_stdio(false);
  std::string line;
  std::cout << "READY\n" << std::flush;
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    auto f = split(line, '\t');
    if (f.empty()) continue;
    try {
      if (f[0] == "LIST") cmdList();
      else if (f[0] == "OPEN" && f.size() >= 2) cmdOpen(f[1]);
      else if (f[0] == "CLOSE") { if (g_dev) { g_dev->Close(); g_dev.Reset(); } std::cout << "OK\n"; }
      else if (f[0] == "EXEC" && f.size() >= 4) {
        unsigned op = std::stoul(f[1], nullptr, 0);
        std::vector<unsigned> ps;
        if (!f[2].empty()) for (auto& x : split(f[2], ',')) if (!x.empty()) ps.push_back(std::stoul(x));
        std::vector<uint8_t> out;
        if (f.size() >= 5 && f[4] != "-") out = b64dec(f[4]);
        cmdExec(op, ps, f[3].empty() ? 'N' : f[3][0], out);
      } else std::cout << "ERR\tunknown command\n";
    } catch (...) { std::cout << "ERR\texception\n"; }
    std::cout << std::flush;
  }
  if (g_dev) g_dev->Close();
  CoUninitialize();
  return 0;
}
