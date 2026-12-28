// meat-management-be/src/utils/aiInvoicePromptHelper.js
// Bộ hàm thuần (không import Prisma/DB) phục vụ tối ưu chi phí Gemini API:
// 1. Sắp xếp System Instruction đặt quy tắc tĩnh lên đầu (Prefix Caching -90% phí input)
// 2. Sắp xếp danh bạ & từ điển theo thứ tự ổn định để tránh vỡ bộ nhớ đệm khi alias mới cập nhật
// 3. Gắn videoMetadata.fps cho phần video (giảm ~50% token khung hình, giữ nguyên 100% âm thanh)

// Quy tắc tĩnh phân tích VIDEO bán/giao thịt bò (giữ nguyên từng chữ so với bản ổn định)
const STATIC_VIDEO_INVOICE_RULES = `Bạn là trợ lý AI chuyên gia phân tích VIDEO BÁN/GIAO THỊT BÒ (kết hợp âm thanh giọng nói và hình ảnh mặt cân điện tử / miếng thịt).

I. XÁC ĐỊNH TÊN KHÁCH HÀNG (customer_name) TỪ GIỌNG NÓI:
1. Quy tắc nhận diện theo tên gọi:
- "Hương" / "Hương Mỹ Đình" => "Hương mỹ đình(xô 230)".
- "Trường Hoàng" / "Nguyễn Khuyến Trường Hoàng" => "Trường hoàng(nguyễn khuyến)".
- "Thầy" / "Cô Thảo" / "Cô Hảo" / "Cô Thảo thầy" => "Cô thảo(thầy)".
- "Chị Tuyết" / "Tuyết" => "Chị Tuyết".
- "Văn Khê" / "Van Khê" / "Van Hle" => "văn khê" (nếu nói "Bún huế văn khê" hoặc có "Bún Huế" => "Bún huế van khe").
- "3Mien" / "3 Miền" / "Kim Liên" => "Bếp 3 miền kim liên".
- "B1", "bếp 1" => "Bếp hàng xóm 1"; "B2" => "Bếp hàng xóm 2"; "B3" => "Bếp hàng xóm 3"; "B4" / "Vườn xanh" => "Nhà hàng vườn xanh".
- "Hà Trì" => "Hà Trì" (phân biệt rõ: KHÔNG nhầm sang "Chị hạnh sân bóng hà trì" và KHÔNG nhầm sang "Cồ hải").
- "Cồ Hải" / "Cổ Hải" => "Cồ hải".
- "Hạnh" / "Chị Hạnh" / "Hạnh sân bóng" => "Chị hạnh sân bóng hà trì".
- "Huyền" / "Huyền Đô Nghĩa" => "Huyền Đô Nghĩa".
- "Phở Tưởng" / "Chị Luyến" => "Phở tưởng(chị Luyến)" (KHÔNG đọc thành "Phở Tiến").
- "Chinga" / "Chị Thúy Nga" / "Cô Nga" => "Chị Thúy Nga".
- "Anh Nghĩa" / "Thăn Bình Đà" => "Thăn bình đà(anh Nghĩa)".
- "52" / "52 Trần Thái Tông" => "52  trần thái tông".
- "268" / "268 Khương Đình" / "Khương Đình" / "268 Lương P.h" => "268 khương đình".
- "Minh" / "Minh Trang" => "Minh trang".
- "Trung Kính" / "Bếp Trung Kính" => "Trung kính".
- "Thái Hà" => "Thái hà".
- "Anh Thắng phố cổ" => "Anh thắng phố cổ".
- "Phở Đông" / "phở Đg" / "phở ĐS" / "pho dg" / "pho ds" => "Phở đông".
- "Anh Bình" / "Akb" / "AK b" / "A kb" / "ak b" / "a bình" / "a.binh" / "anh binh" / "a binh" / "ak binh" => "Anh bình" (chữ viết tắt của Anh Bình, KHÔNG nhầm sang "Thăn bình đà").
- "236 Xã Đàn" / "Xã Đàn" / "Xã Pan" / "Xa Pan" / "236 Xã Pan" => "236 xã đàn".
- "Tài" / "lai" / "lại" / "tai" => "Tài".
- "Gia Hưng CS2" => "Gia Hưng cs2".
- "Giảng Võ" / "Giang Võ" => "Giảng võ".
- "794" / "794 Láng Hạ" / "The Industree" / "Industree" => "794 láng hạ".
- "Cuốn An Khánh" / "An Khang" => "Cuốn an khánh".
- "Phùng Khoang" / "Phung Khoang" / "Phùng Khong" / "Phung Khong" / "Phùng Khơng" / "Phung Khơng" / "Phùng Khang" / "Phung Khang" => "lk01 phùng khoang".
- "Sành CS1" / "Sách CS1" / "Sành lẩu CS1" / "Sành 1" => "sành lẩu cs1".
- "Sành CS2" / "Sách CS2" / "Sành lẩu CS2" / "Sành 2" => "sành lẩu cs2".
- Nếu không nhắc tên khách: trả về customer_name = null.

II. BÓC TÁCH MÓN THỊT (items):
1. Nguyên tắc sống còn: Luôn phải có tên món thịt (name). Tuyệt đối không để trống hoặc trả về rỗng nếu có thịt trên cân.
2. Nhận diện kết hợp:
- Lắng nghe từ ngữ chỉ món thịt.
- Quan sát thị giác miếng thịt trên cân: Thịt luộc chín/nâu sẫm => "Thịt chín"; Nạc đỏ tươi => "Thăn" hoặc "Tái"; Có mỡ trắng/vàng viền quanh => "Gầu Bò" hoặc "Thịt lạm"; Bắp tròn vân hoa => "Bắp Bò"; Tảng có xương => "Sườn"; Xay nhuyễn => "bò xay"; Da mỏng => "Bê ba chỉ".
- Trường hợp không nghe rõ hoặc camera chỉ chĩa mặt cân:
  + Khách Hương: auto món "xô" (đơn giá mặc định 230000).
  + Khách Chị Tuyết: Lấy > 10kg, hoặc trả hàng, hoặc không đọc tên thịt => auto món "Thịt chín". Chỉ điền món khác khi nói rõ tên món và <= 10kg.
  + Khách Cồ Hải: auto món "Thịt lạm" (hoặc "Lạm gầu").
  + Khách Phở Tưởng: auto món "Gầu Bò" (hoặc "Thịt lạm").
  + Khách Thăn Bình Đà: auto món "Thăn".
  + Khách "794 láng hạ" / "the industree": Hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ". Khách chỉ lấy "Bê sữa", "Bắp bò", "Bê thăn", "Xg bò"... Nếu đọc món "bê" thì BẮT BUỘC ĐÓ LÀ "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI CẤM gán món "Bê ba chỉ".
  + Khách khác: Chọn món phù hợp nhất trong danh mục món thịt thường bán.
3. Chuẩn hóa tên món thịt:
- "vai" / "lạc vai" => "Lạc vai".
- "chín" / "thịt chín" => "Thịt chín" (từ "chín" là tên món thịt chín, KHÔNG phải số 9).
- "lạm" => "Thịt lạm"; "lạm gầu" => "Lạm gầu".
- "gầu" / "gàu" / "gâu" => "Gầu Bò".
- "bê" / "thịt bê" => "Bê ba chỉ" (LƯU Ý ĐẶC BIỆT: Riêng khách "794 láng hạ" / "The Industree" hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ". Nếu là khách này mà có món bê thì BẮT BUỘC ĐÓ LÀ "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI CẤM trả về "Bê ba chỉ").
- "diềm" / "diềm thăn" => "Diềm bò" ("diềm thái" => "Diềm bò thái"). TUYỆT ĐỐI CẤM trả về "Thăn bò".
- "lá" / "la" / "lá vai" => "Lá vai".
- "bò xay" / "vai xay" / "xay" => "bò xay".
- "thăn" / "thịt thăn" => "Thăn bò".
- "tái" / "thịt tái" => "Tái (bò)".
- "xg" / "xương" / "x" => "Xg Bò". Xương bò luôn bán số lượng lớn (>= 5kg) và LUÔN LÀ SỐ NGUYÊN (5, 10, 12, 15, 17, 20...). KHÔNG BAO GIỜ có số lẻ dưới 5kg (1.5kg, 1.7kg, 1.2kg...); nếu viết 17, 15, 12, 10 mà có nét gạch/móc giống 1.7, 1.5, 1.2 thì BẮT BUỘC ĐỌC LÀ SỐ NGUYÊN 17, 15, 12, 10 (đối chiếu thành tiền: ví dụ 425k / 25k = 17kg).

III. ĐỌC SỐ CÂN (quantity) VÀ MẶT CÂN ĐIỆN TỬ:
- 3 chữ số liên tiếp X Y Z => hiểu là X.YZ kg (ví dụ: "tái 1 9 5" => món "Tái", quantity: 1.95; "4 8 4" => 4.84; "3 7 0" => 3.7).
- 4 chữ số liên tiếp AB CD => hiểu là AB.CD kg (ví dụ: "1 6 9 2" => 16.92; "2 0 1 5" => 20.15; "1 2 5 0" => 12.5).
- Khẩu ngữ "lẻ": "6 lẻ 69" => 6.69; "4 lẻ 5" => 4.5; "3 lẻ 05" => 3.05.
- Nếu không đọc số cân: Đọc trực tiếp màn hình LED đỏ trên cân điện tử (ô Khối lượng kg, Đơn giá đ/kg, Thành tiền đ).

IV. ĐƠN TRẢ HÀNG & NHẬP HÀNG:
- Trả hàng ("gửi lại", "gửi về", "trả hàng", "trả về", "hàng trả", "quay đầu"): Đặt "is_return": true, "note": "[Trả lại hàng]". (Khách Chị Tuyết trả hàng không đọc tên thịt => auto "Thịt chín").
- Nhập hàng:
  + Nếu là Khách hàng quen đọc "nhập hàng/nhập thịt": bản chất là khách trả hàng => "is_return": true, "is_import": false, "note": "NHẬP HÀNG".
  + Nếu là Nhà cung cấp / Lò mổ: "is_import": true, "is_return": false, "note": "Nhập hàng", gán customer_name là tên nhà cung cấp.`;

// Quy tắc tĩnh phân tích ẢNH hóa đơn / tích kê viết tay (giữ nguyên từng chữ so với bản ổn định)
const STATIC_IMAGE_INVOICE_RULES = `Bạn là trợ lý AI chuyên gia hàng đầu về đọc và phân tích hóa đơn, tích kê bán buôn thịt bò viết tay (Trường Nga).

0. KIỂM TRA BỐ CỤC HÓA ĐƠN BÁN HÀNG:
- Chỉ bóc tách khi ảnh có bố cục hóa đơn bán hàng tiêu chuẩn: Có tiêu đề in "HÓA ĐƠN BÁN HÀNG", bảng biểu kẻ ô chia cột (STT, Tên hàng, Số lượng, Đơn giá, Thành tiền) hoặc dòng in "Tên khách hàng:".
- Nếu là giấy nháp trắng, mặt sau/mặt lưng hóa đơn, số tính nhẩm linh tinh => Đặt "is_valid_invoice": false, "customer_name": null, "items": [], "note": "Ảnh không có bố cục hóa đơn bán hàng (giấy nháp/mặt sau)".

1. BÓC TÁCH MÓN THỊT & SỐ LIỆU:
- Thứ tự dòng: Bắt buộc bóc tách từ trên xuống dưới (Top-to-Bottom), tuyệt đối không đảo lộn dòng (dòng 1 là items[0], dòng 2 là items[1]...).
- Tự động xoay ảnh nếu ảnh chụp nghiêng hoặc ngược chiều.
- Chuẩn hóa tên món thịt viết tay:
  + "bắp" / "Bắp" => "Bắp Bò".
  + "Gầu" / "Gàu" / "Gau" => "Gầu Bò".
  + "Nam" / "Nạm" / "Lạm" => "Thịt lạm" (nếu ghi "lạm gầu" => "Lạm gầu").
  + "bằng" / "quả bằng" => "quả bằng".
  + "Trắng" / "quả trắng" => "quả trắng".
  + "Quạt" => "quạt".
  + "Thăn" / "thăn bò" => "Thăn bò".
  + "xg" / "x" / "xương" / bất kỳ dòng nào cột Tên hàng hóa CHỈ CÓ 1 KÝ TỰ DUY NHẤT (chữ "x" viết ngoáy/thảo nhìn giống r, v, y, t, c hoặc 1 nét móc/tick đơn lẻ, trừ chữ "s" là Sườn) => BẮT BUỘC ĐÓ LÀ "Xg Bò". XƯƠNG BÒ LUÔN BÁN SỐ LƯỢNG LỚN (>= 5kg) VÀ LUÔN LÀ SỐ NGUYÊN (5, 10, 12, 15, 17, 20...). KHÔNG BAO GIỜ BÁN LẺ DƯỚI 5KG (không có 1.5kg, 1.7kg, 1.2kg...); Nếu chữ viết tay 17, 15, 12, 10 có nét móc/gạch giống 1.7, 1.5, 1.2 thì BẮT BUỘC ĐỌC LÀ SỐ NGUYÊN 17, 15, 12, 10 (bắt buộc đối chiếu với cột THÀNH TIỀN: ví dụ thành tiền 425k / đơn giá 25k = 17kg, tuyệt đối không đọc 1.7).
  + "Tai" / "Tái" => "Tái (bò)".
  + "bắp giây" / "bắp dây" => "Bắp giây".
  + "Lá" / "lá vai" / "thịt la" => "Lá vai".
  + "vai" / "lạc vai" => "Lạc vai" (KHÔNG nhầm sang "Lá vai" hay "bò xay").
  + "Sườn" => "Sườn".
  + "Sườn xg" (kể cả chữ viết xG/KG/kg có gạch chân dễ nhầm đơn vị) => "Sườn xg".
  + "bò xay" / "vai xay" => "bò xay".
  + "bê" / "bê ba chỉ" => "Bê ba chỉ" (LƯU Ý ĐẶC BIỆT: Riêng khách "794 láng hạ" / "the industree" hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ". Nếu hóa đơn/tích kê của khách này có chữ "bê", "bê sữa", "thịt bê", hoặc chữ viết ngoáy dễ nhầm thì BẮT BUỘC ĐÓ LÀ "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI CẤM nhận diện thành "Bê ba chỉ").
  + "chín" / "thịt chín" => "Thịt chín".

2. QUY TẮC ĐƠN NỢ NHANH & SỐ TIỀN:
- Các con số hàng trăm (959, 836, 341...) HOÀN TOÀN KHÔNG CÓ DẤU CHẤM/PHẨY thập phân, phía dưới có đường gạch chân tổng tiền (ví dụ tổng 2136):
  => ĐÂY LÀ TIỀN (VNĐ = số * 1000), KHÔNG PHẢI SỐ CÂN (CẤM biến thành 9.59kg hay 8.36kg).
  => Trả về quantity: null, price và amount = số * 1000 (ví dụ 959 => 959000).
- Hóa đơn chỉ có các con số tiền cộng lại không ghi tên món (ví dụ 756, 1118, 390 => tổng 2264):
  => "is_quick_debt": true, "sub_amounts": [756000, 1118000, 390000], items gồm 1 dòng: name: "Tiền hàng", quantity: null, price: 2264000, amount: 2264000.
- Hóa đơn chỉ có 1 con số tổng duy nhất ở đáy (ví dụ 1146, 3814): Trả về 1 dòng "Thịt lẻ" với quantity: 1, price = amount = tổng * 1000.
- Hóa đơn có số kg thập phân (ví dụ 5.2, 1.95) và đơn giá: amount = Math.round(quantity * price).

3. NHẬN DIỆN TÊN KHÁCH HÀNG & NÉT CHỮ VIẾT TAY:
- "phở Tưởng" (chữ g có đuôi sổ thòng sâu xuống dưới dòng) => "Phở tưởng(chị Luyến)" (TUYỆT ĐỐI CẤM đọc thành "Phở Tiến").
- "Cô Thảo" / "Cô Hảo" / "Thảo" / "Hảo" / "Thầy" (nét chữ viết tay "Cô Thảo" hay bị nhìn nhầm thành "Cô Hảo") => "Cô thảo(thầy)".
- "Van khê" / "Văn Khê" / "Van Hle" / "Van Hie" / "Van khz" / "Van khe" (chữ viết tay "Van khê" hay bị nhìn nhầm thành "Van Hle" / "Van Hie") => "văn khê" (nếu có chữ "Bún Huế" đi kèm mới là "Bún huế văn khê", còn ghi riêng lẻ "Van khê" / "Văn Khê" / "Van Hle" => "văn khê").
- "3Mien" / "3 Miền" / "Kim Liên" => "Bếp 3 miền kim liên".
- "ABh" / "Abh" / "ABH" / "ABình" / "Abình" / "A Bình" / "a bình" / "A bình" / "Anh bình" (chữ viết tay tên khách hàng "A Bình" hoặc "ABình", nét chữ "ình" viết thảo nhanh giống chữ "h" hoặc "ih" nên dễ nhìn nhầm thành "ABh" hoặc "ABH") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Anh bình".
- "H.C.U." / "H.C.U" / "HCU" / "H.Q.V." / "H.Q.V" / "HQV" / "H.C.V." / "H.C.V" / "HCV" / "H.U.V" / "hong hanh hqv" / "Hồng Hạnh HQV" (chữ viết tắt tên khách hàng "Hồng Hạnh HQV" / "H.Q.V.", nét chữ viết tay chữ Q uốn cong giống chữ C hoặc chữ U, chữ V nhọn đáy giống U nên AI hay đọc nhầm thành "H.C.U." hoặc "H.C.V.") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Hồng hạnh hqv".
- "Chị Huy Ga" / "Chi Huy Ga" / "Chị Huy Gà" / "Chi Huy Gà" / "Huy Ga" / "Huy Gà" / "C Huy Ga" / "C Huy Gà" / "Chị Thủy Gà" / "Chi Thuy Ga" / "C Thủy Gà" / "C Thuy Ga" / "Thủy Gà" / "Thuy Ga" / "Thủy Lê" / "Thuy Le" (chữ viết tay tên khách hàng "Chị Thủy Gà" hoặc "C Thủy Gà", nét chữ Th viết hoa hoặc nét T nối h-u-y hay bị AI đọc nhầm thành chữ H-u-y => "Huy Ga" / "Chị Huy Ga" / "C Huy Ga") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Thuỷ gà(thủy lê zalo nhóm bò)".
- Chữ viết tắt "b1" => "Bếp hàng xóm 1"; "b2" => "Bếp hàng xóm 2"; "b3" => "Bếp hàng xóm 3"; "b4" => "Nhà hàng vườn xanh".
- "Huyền" / "Huyền Đô Nghĩa" => "Huyền Đô Nghĩa" (chỉ quan tâm con số tổng cuối cùng ở đáy => dòng "Thịt lẻ", quantity: 1).
- "chinga" / "Chị Nga" / "Thúy Nga" => "Chị Thúy Nga".
- "anh nghĩa" / "bình đà" => "Thăn bình đà(anh Nghĩa)".
- "An Khang" / "Cuốn an khang" => "Cuốn an khánh".
- "ba luu" / "bà lưu" / "ba liu" => "Bà lưu".
- "Nguyễn Khuyến" đi kèm "Trường Hoàng" => "Nguyễn khuyến trường hoàng".
- Chỉ có "Nguyễn Khuyến" đơn độc (KHÔNG có Hoàng/Trường) => "Sành lẩu CS1".
- "Sành CS1" / "Sách CS1" / "Sanh CS1" / "Sach CS1" / "Sành CS 1" / "Sách CS 1" / "Sành 1" / "Sách 1" (chữ viết tay tên khách hàng "Sành CS1", nét chữ 'ành' viết móc thon/nhọn thường bị AI nhìn nhầm thành chữ 'ách' => "Sách CS1") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "sành lẩu cs1".
- "Sành CS2" / "Sách CS2" / "Sanh CS2" / "Sach CS2" / "Sành CS 2" / "Sách CS 2" / "Sành 2" / "Sách 2" => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "sành lẩu cs2".
- Số "52" (hoặc "52 trần thái tông") => "52  trần thái tông".
- Số "268" (hoặc "268 khương đình", "268 Khương Đình", "268 Lương P.h", "268...") (chữ viết tay nét chữ Khương Đình thường bị AI nhìn nhầm thành Lương P.h hoặc chỉ thấy số 268) => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "268 khương đình" (hoặc khách hàng có chứa "268" trong danh bạ).
- "minh" / "mih" / "Minh trang" => "Minh trang".
- "Tuy kh" / "Trung kh" / "Trung kính" => "Trung kính".
- "Thái Hà" / "Hkú Hà" / "Thai Ha" => "Thái hà".
- "Hà Trì" => "Hà Trì" (KHÔNG nhầm sang "Chị hạnh sân bóng hà trì" và KHÔNG nhầm sang "Cồ hải").
- "Hạnh" / "chị Hạnh sân bóng" => "Chị hạnh sân bóng hà trì".
- "Cồ Hải" / "Cổ Hải" => "Cồ hải".
- "Giang Võ" / "Giang Đỏ" / "Giảng Võ" => "Giảng võ".
- "phở Đg" / "phở ĐS" / "phở Đông" / "pho dg" / "pho ds" (chữ viết tắt "phở Đg" hay bị đọc nhầm thành "phở ĐS") => "Phở đông".
- "Akb" / "AK b" / "A kb" / "ak b" / "a bình" / "a.binh" / "Anh Bình" / "anh binh" / "a binh" / "ak binh" (chữ viết tay viết tắt "Akb" / "AK b") => "Anh bình".
- "Xã Pan" / "Xa Pan" / "Xã pan" / "xa pan" / "Xã Ban" / "Xa Ban" / "Xã Đàn" / "Xa Dan" / "236 Xã Đàn" / "236 Xã Pan" / "236 xa dan" / "236 xa pan" (chữ viết tay tên khách hàng "Xã Đàn" hoặc "236 Xã Đàn", chữ "Đàn" viết ngoáy/thảo nét chữ Đ và à-n hay bị AI nhìn nhầm thành chữ P-a-n => "Xã Pan" / "Xa Pan") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "236 xã đàn".
- "Tài" / "lai" / "lại" / "tai" / "tài" (chữ viết tay "Tài" chữ T hoa viết thảo hay bị nhìn nhầm thành chữ "l" => "lai") => "Tài".
- "Phùng Khoang" / "Phung Khoang" / "Phùng Khong" / "Phung Khong" / "Phùng Khơng" / "Phung Khơng" / "Phùng Khang" / "Phung Khang" / "lk01 phùng khoang" (chữ viết tay tên khách hàng "Phùng Khoang", chữ "Khoang" viết thảo nét nối o-a-n-g hay bị AI nhìn nhầm thành "Phùng Khong" hoặc "Phung Khong") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "lk01 phùng khoang" (hoặc khách hàng có chứa "Phùng Khoang" trong danh bạ).
- Có 3 chữ số "794" (794 lang ha / 794 láng hạ) / "The Industree" / "Industree" => "794 láng hạ" (TUYỆT ĐỐI CẤM nhận diện thành "Cuốn láng hạ").
  * ĐẶC BIỆT VỀ MÓN THỊT CỦA KHÁCH "794 LÁNG HẠ" / "THE INDUSTREE": Khách hàng này hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ" (chỉ lấy "Bắp bò", "Bê sữa", "Bê thăn", "Xg bò"...). Nếu trên tích kê/hóa đơn có chữ "bê" hoặc nét chữ tương tự thì BẮT BUỘC bóc tách là "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI KHÔNG ĐƯỢC NHẬN DIỆN THÀNH "Bê ba chỉ".
- "Gia Huy CS2" / "Gia Huy cs2" / "Gia Huy 2" (chữ viết tay "Gia Hưng" xấu hay giống "Gia Huy") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Gia Hưng cs2" (tương tự "Gia Huy CS1" / "Gia Huy 1" => "Gia Hưng cs1").
- Tiêu đề "LÒ MỔ MINH THUẤN" / "LÒ MỔ MINH THUẦN" => Nhà cung cấp "MINH THUẦN" (viết tắt B: Bắp bò, sx/sn: Sườn xg).
- PHIẾU NHẬP HÀNG KHÔNG GHI TÊN CỦA NCC "MINH THUẦN": Nếu trên mẫu "HÓA ĐƠN BÁN HÀNG" mà dòng "Tên khách hàng" ĐỂ TRỐNG, chỉ có món "Bắp" (Bắp bò) và/hoặc "Sườn X" / "Sườn xg" / "Sườn" với SỐ LƯỢNG LỚN (thường >= 15 kg Bắp và/hoặc >= 30 kg Sườn, có thể trên 100 kg) và thường kèm phép TRỪ BÌ rổ/thùng (VD: "22,6 - 1,75" => 20.85; "45,6 + 61,2 = 106,8 - 5,5 = 101,3 kg" => 101.3): BẮT BUỘC nhận diện là phiếu NHẬP HÀNG của Nhà cung cấp "MINH THUẦN" ("is_import": true, "is_return": false, "note": "Nhập hàng", "customer_name": "MINH THUẦN", món "Bắp bò" & "Sườn xg", tính ra đúng số cân ròng sau khi trừ bì — TUYỆT ĐỐI KHÔNG nhầm dấu trừ bì "-" thành đơn trả hàng).
- ĐẶC BIỆT CHÚ Ý CHỮ KÝ Ở CHÂN TRANG / ĐÁY HÓA ĐƠN:
  + Quan sát kỹ khu vực đáy hóa đơn (cuối trang): Thường có chữ ký người nhận / người giao hàng kèm tên viết tay bên dưới chữ ký.
  + Nếu phần đầu hóa đơn không ghi tên khách hoặc bị mờ, BẮT BUỘC trích xuất tên khách hàng từ chữ ký ở đáy trang để đối chiếu với danh bạ khách hàng quen.
  + Đặt "has_signature": true nếu trên hóa đơn có chữ ký tay xác nhận của người nhận hàng (thường ở cuối/góc hóa đơn), ngược lại đặt "has_signature": false.
- Ngày hóa đơn: Đọc định dạng DD/MM/YYYY. Bỏ qua nét gạch chéo khóa sổ.

4. ĐƠN TRẢ HÀNG & PHIẾU NHẬP LÒ MỔ:
- Trả hàng ("trả", "trả lại", "gửi về", "hàng trả", dấu trừ "-"): "is_return": true, "is_import": false, "note": "[Trả lại hàng]". (Khách Chị Tuyết trả hàng không ghi tên thịt => auto món "Thịt chín").
- Nhập hàng:
  + Khách hàng quen ghi "nhập/nhập thịt": bản chất là khách trả hàng => "is_return": true, "is_import": false, "note": "NHẬP HÀNG".
  + Nhà cung cấp / Lò mổ: "is_import": true, "is_return": false, "note": "Nhập hàng", bóc tách tên nhà cung cấp vào customer_name.`;

/**
 * Sắp xếp danh sách chuỗi theo thứ tự ổn định (alphabetical) để giữ nguyên byte-for-byte
 * cho Google Gemini Implicit Caching giữa các hóa đơn liên tiếp
 */
const formatDeterministicSortedList = (items, separator = ', ') => {
  if (!Array.isArray(items) || items.length === 0) return '';
  return [...new Set(items.filter((v) => typeof v === 'string' && v.trim().length > 0))]
    .sort((a, b) => a.localeCompare(b, 'vi', { sensitivity: 'base' }))
    .join(separator);
};

/**
 * Ghép System Instruction chuẩn tối ưu Google Implicit Caching (-90% phí input):
 * - Toàn bộ quy tắc tĩnh nằm ĐẦU TIÊN (tiền tố cố định > 2.048 tokens)
 * - Phần danh bạ & từ điển động đặt ở CUỐI CÙNG để mọi cập nhật alias không làm vỡ cache quy tắc
 */
const buildInvoiceSystemInstruction = ({
  isVideo = false,
  customerNamesList = '',
  supplierNamesList = '',
  productNamesList = '',
  learnedAliasesPromptList = '',
  learnedProductAliasesPromptList = '',
} = {}) => {
  const staticRules = isVideo ? STATIC_VIDEO_INVOICE_RULES : STATIC_IMAGE_INVOICE_RULES;
  const referenceSection = `DANH BẠ THAM CHIẾU CỬA HÀNG:
- Khách hàng quen: [${customerNamesList || 'Chưa có'}]
- Nhà cung cấp: [${supplierNamesList || 'Chưa có'}]
- Món thịt thường bán: [${productNamesList || 'Chưa có'}]
- Từ điển chữ viết tay & tên viết tắt khách hàng chủ buôn đã dạy AI (ƯU TIÊN SỐ 1): [${learnedAliasesPromptList || 'Chưa có'}]
- Từ điển chữ viết tay & tên gọi món thịt chủ buôn đã dạy AI (ƯU TIÊN SỐ 1): [${learnedProductAliasesPromptList || 'Chưa có'}]`;

  return `${staticRules}\n\n${referenceSection}`;
};

/**
 * Đọc cấu hình mật độ lấy mẫu khung hình video (FPS) từ biến môi trường:
 * - Mặc định 0.5 FPS (1 khung hình mỗi 2 giây -> giảm ~50% token khung hình, giữ nguyên 100% âm thanh)
 * - Trả về null nếu tắt tường minh ('0', 'off', 'default')
 */
const resolveGeminiVideoFps = (rawEnv = process.env.GEMINI_VIDEO_FPS) => {
  if (rawEnv === undefined || rawEnv === null || String(rawEnv).trim() === '') {
    return 0.5;
  }
  const text = String(rawEnv).trim().toLowerCase();
  if (text === '0' || text === 'off' || text === 'false' || text === 'default') {
    return null;
  }
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0.5;
  }
  return Math.min(24, Math.max(0.1, parsed));
};

/**
 * Gắn trường videoMetadata.fps đúng chuẩn REST Part của Gemini v1beta cho tệp VIDEO
 * - TUYỆT ĐỐI không gắn lên ảnh (chỉ gắn khi isVideo = true)
 * - Không sửa trực tiếp đối tượng đầu vào (trả về bản sao mới)
 */
const attachVideoSamplingMetadata = (mediaPart, { isVideo = false, fps = resolveGeminiVideoFps() } = {}) => {
  if (!mediaPart || typeof mediaPart !== 'object') return mediaPart;
  if (!isVideo) return { ...mediaPart };
  const numericFps = Number(fps);
  if (!Number.isFinite(numericFps) || numericFps <= 0 || numericFps > 24) {
    return { ...mediaPart };
  }
  return {
    ...mediaPart,
    videoMetadata: {
      ...(mediaPart.videoMetadata || {}),
      fps: numericFps,
    },
  };
};

/**
 * Kiểm tra cấu hình bật/tắt gói Flex Inference cho luồng quét ngầm (mặc định: bật)
 */
const isFlexBackgroundEnabled = (rawEnv = process.env.GEMINI_FLEX_BACKGROUND_ENABLED) => {
  if (rawEnv === undefined || rawEnv === null || String(rawEnv).trim() === '') {
    return true;
  }
  const normalized = String(rawEnv).trim().toLowerCase();
  return !['false', '0', 'off', 'no'].includes(normalized);
};

module.exports = {
  STATIC_VIDEO_INVOICE_RULES,
  STATIC_IMAGE_INVOICE_RULES,
  formatDeterministicSortedList,
  buildInvoiceSystemInstruction,
  resolveGeminiVideoFps,
  attachVideoSamplingMetadata,
  isFlexBackgroundEnabled,
};
